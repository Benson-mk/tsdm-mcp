import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { bountyObservation, parseBountyBody, publicationTerms } from './bounty-terms.mjs';
import { createSpecialReview } from './special-review.mjs';
import { sendAnnotations } from './send-evidence.mjs';
const accountInput = z.string().optional().describe('Select an approved account alias.');
const id = z.string().regex(/^[1-9]\d*$/);
const targetInput = { boardId: id, threadId: id };
const choiceInput = z.discriminatedUnion('operation', [
    z.strictObject({ operation: z.literal('publish'), boardId: id, subject: z.string().trim().min(1),
        message: z.string().min(1), reward: z.number().int().positive(), categoryId: id.optional() }),
    z.strictObject({ operation: z.literal('award'), ...targetInput, postId: id, page: z.number().int().positive().optional() }),
]);
const readOnly = { readOnlyHint: true, openWorldHint: true };
const successes = new Set(['ok', 'review', 'published', 'awarded', 'acknowledged', 'moderation', 'browser_handoff', 'prior_award_verified']);
function result(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
        ...(!successes.has(data.status) && { isError: true }) };
}
function threadURL(origin, threadId) {
    return new URL(`/forum.php?mod=viewthread&tid=${threadId}`, origin);
}
async function readBounty(options, uid, boardId, threadId) {
    const session = options.session();
    if (!session)
        return;
    const destination = threadURL(options.origin, threadId);
    destination.searchParams.set('tsdmapp', 'json');
    destination.searchParams.set('nodoc', '1');
    const url = destination.href;
    try {
        const response = await options.transport.request(url, { method: 'GET', fresh: true, session });
        if (response.status !== 200 || response.redirect !== 'none' || response.url !== url)
            return;
        return bountyObservation(parseBountyBody(response.body), uid, boardId, threadId);
    }
    catch {
        return undefined;
    }
}
function observeBountyReads(options, choice) {
    let editor;
    let thread;
    const transport = { async request(url, request) {
            if (request.method !== 'GET' || ('effect' in request && request.effect === true))
                throw new Error('Bounty reads cannot dispatch an effect.');
            const response = await options.transport.request(url, request);
            if (response.status === 200 && response.redirect === 'none' && response.url === url) {
                const address = new URL(url);
                if (address.origin !== options.origin || address.pathname !== '/forum.php')
                    return response;
                const query = address.searchParams;
                if (query.get('mod') === 'post' && query.get('action') === 'newthread' &&
                    query.get('fid') === choice.boardId && query.get('special') === '3')
                    editor = parseBountyBody(response.body);
                if (query.get('mod') === 'viewthread')
                    thread = parseBountyBody(response.body);
            }
            return response;
        } };
    return { options: { ...options, transport }, editor: () => editor, thread: () => thread };
}
function bountyEffectTransport(transport, origin, choice) {
    return { request(url, request) {
            const address = new URL(url);
            const query = address.searchParams;
            const exact = choice.operation === 'publish'
                ? query.get('mod') === 'post' && query.get('action') === 'newthread' &&
                    query.get('fid') === choice.boardId && query.get('topicsubmit') === 'yes'
                : query.get('mod') === 'misc' && query.get('action') === 'bestanswer' && query.get('tid') === choice.threadId &&
                    query.get('pid') === choice.postId && query.get('bestanswersubmit') === 'yes';
            if (!request.effect || request.method !== 'POST' || address.origin !== origin || address.pathname !== '/forum.php' || !exact) {
                throw new Error('Unexpected bounty effect.');
            }
            return transport.request(url, request);
        } };
}
function prepareBounty(source, uid, choices, guard) {
    const { options, editor, thread } = source;
    const stop = (status, details) => ({ status: 'stop', result: { status, ...details } });
    return async ({ client }) => {
        if (choices.operation === 'award') {
            const { boardId, threadId, postId, page } = choices;
            const opened = await client.prepareSpecialAction({ operation: 'bounty-answer', boardId, threadId, postId, page });
            if (opened.kind === 'browser-handoff')
                return stop('browser_handoff', { destination: opened.destination });
            if (opened.kind !== 'action-form')
                return stop(opened.kind.replaceAll('-', '_'));
            const served = bountyObservation(thread(), uid, boardId, threadId);
            if (!served || served.resolved)
                return stop('browser_handoff', { destination: threadURL(options.origin, threadId).href });
            const { reward, credit } = served;
            return { status: 'ready', terms: { reward, credit }, async submit() {
                    const outcome = await client.submitSpecialAction(opened.form, {});
                    if (outcome.kind === 'bounty-answer-selected') {
                        const observed = await readBounty(options, uid, boardId, threadId);
                        if (observed?.bestPostId === postId) {
                            guard.settle();
                            return { status: 'awarded', bestPostId: postId };
                        }
                        return { status: 'acknowledged', verification: 'unavailable', nextStep: 'inspect_forum_bounty' };
                    }
                    if (outcome.kind === 'refused') {
                        guard.settle();
                        return { status: 'refused', ...(outcome.code && { code: outcome.code }) };
                    }
                    return guard.dispatched ? { status: 'unknown', nextStep: 'inspect_forum_bounty' } : { status: outcome.kind.replaceAll('-', '_') };
                } };
        }
        const { boardId, subject, message, categoryId, reward } = choices;
        const opened = await client.openSpecialThread(boardId, 'bounty');
        if (opened.kind === 'browser-handoff')
            return stop('browser_handoff', { destination: opened.destination });
        if (opened.kind !== 'post-form')
            return stop(opened.kind.replaceAll('-', '_'));
        const terms = publicationTerms(editor(), uid, boardId, reward);
        if (!terms || opened.form.verification.length) {
            const destination = new URL(`/forum.php?mod=post&action=newthread&fid=${boardId}&special=3`, options.origin).href;
            return stop('browser_handoff', { destination });
        }
        if (terms.reward < terms.minimum || (terms.maximum !== null && terms.reward > terms.maximum) || terms.total > terms.available) {
            return stop('reward_unavailable', { terms });
        }
        const categories = opened.form.categories;
        if (categoryId !== undefined && !categories.some(({ id: category }) => category === categoryId))
            return stop('category_unavailable');
        return { status: 'ready', terms, preview: { categories }, async submit() {
                const outcome = await client.createSpecialThread(opened.form, { subject, message, categoryId, settings: { kind: 'bounty', price: reward } });
                if (outcome.kind === 'created') {
                    const observed = bountyObservation(thread(), uid, boardId, outcome.post.threadId);
                    if (observed?.reward === reward && isDeepStrictEqual(observed.credit, terms.credit)) {
                        guard.settle();
                        return { status: 'published', post: outcome.post, reward, credit: terms.credit };
                    }
                    return { status: 'unknown', post: outcome.post, nextStep: 'inspect_forum_bounty' };
                }
                if (outcome.kind === 'moderation' || outcome.kind === 'refused' || outcome.kind === 'challenge-refused') {
                    guard.settle();
                    return { status: outcome.kind === 'moderation' ? 'moderation' : 'refused' };
                }
                if (outcome.kind === 'redisplayed')
                    return { status: 'unknown', destination: outcome.destination };
                return guard.dispatched ? { status: 'unknown', nextStep: 'inspect_forum_bounty' } : { status: outcome.kind.replaceAll('-', '_') };
            } };
    };
}
export function registerBountyTools(server, access, withCreditEffect) {
    const review = createSpecialReview();
    async function act(account, choices, request, token) {
        const { boardId } = choices;
        const target = choices.operation === 'publish' ? { boardId } : { boardId, threadId: choices.threadId, postId: choices.postId };
        const marker = choices.operation === 'publish' ? { kind: 'bounty-publish', boardId } :
            { kind: 'bounty-award', boardId, threadId: choices.threadId, postId: choices.postId };
        if (token !== undefined && !z.uuid().safeParse(token).success)
            return { status: 'stale_review', account, ...target };
        return withCreditEffect(access, { account, request, async onPending(options, uid, pending) {
                if (pending.kind !== 'bounty-award' || choices.operation !== 'award' || pending.boardId !== boardId ||
                    pending.threadId !== choices.threadId)
                    return;
                const observed = await readBounty(options, uid, boardId, pending.threadId);
                if (observed?.bestPostId === pending.postId)
                    return { settled: true, result: { status: 'prior_award_verified', account, uid,
                            boardId, threadId: pending.threadId, bestPostId: pending.postId, dispatch: 'not_dispatched' } };
            } }, async (options, uid, guard) => {
            const source = observeBountyReads(options, choices);
            const outcome = await review(source.options, uid, { account, operation: choices.operation, target, input: choices,
                confirmation: token, signal: request.signal }, prepareBounty(source, uid, choices, guard), {
                generation: guard.bountyRevision(marker),
                // The credit transport advances the generation and records uncertainty atomically before dispatch.
                dispatch() { },
                effectTransport: bountyEffectTransport(guard.transport(marker), options.origin, choices),
            });
            if (outcome.status === 'ready') {
                const { confirmation, ...fields } = outcome;
                return { ...fields, status: 'review', choices, reviewToken: confirmation };
            }
            if (outcome.status === 'changed_terms' || (token !== undefined && !guard.dispatched &&
                ['reward_unavailable', 'category_unavailable', 'browser_handoff', 'refused', 'invalid_response'].includes(outcome.status))) {
                return { status: 'stale_review', account, uid, ...target };
            }
            return outcome;
        });
    }
    const input = { account: accountInput, choices: choiceInput };
    server.registerTool('review_forum_bounty', { description: 'Review a new bounty or an eligible best answer and its forum-disclosed terms.',
        annotations: readOnly, inputSchema: input }, async ({ account, choices }, request) => result(await act(account, choices, request)));
    server.registerTool('confirm_forum_bounty', { description: 'Explicitly confirm the unchanged choices from a bounty review.',
        annotations: sendAnnotations, inputSchema: { ...input, reviewToken: z.string(), confirmed: z.boolean().optional() } }, async ({ account, choices, reviewToken, confirmed }, request) => result(confirmed === true
        ? await act(account, choices, request, reviewToken) : { status: 'confirmation_required', account }));
    server.registerTool('inspect_forum_bounty', { description: 'Read an exact bounty’s published reward and any visible awarded reply independently.',
        annotations: readOnly, inputSchema: { account: accountInput, ...targetInput } }, async ({ account, boardId, threadId }) => result(await access.withVerifiedAccount(account, async (options, uid) => {
        const observed = await readBounty(options, uid, boardId, threadId);
        return { status: observed ? 'ok' : 'unavailable', account, uid, boardId, threadId, ...observed };
    })));
}
