import { createActivityClient, createForumClient } from 'tsdm-sdk';
import { z } from 'zod';
import { createReviewedAttempts } from './reviewed-attempts.mjs';
import { createEffectReview, specialAuthorization, specialResult } from './special-review.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const wireId = z.union([id, z.int().positive()]).transform(String);
const accountInput = z.string().optional();
const threadInput = z.strictObject({ boardId: id, threadId: id, page: z.int().positive().optional() });
const postInput = threadInput.extend({ postId: id, memberId: id });
const choiceInput = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('rate'), scores: z.record(z.string().regex(/^score[1-9]\d*$/), z.int()), reason: z.string(), notify: z.boolean() }),
    z.strictObject({ action: z.literal('report'), message: z.string().min(1) }),
    z.strictObject({ action: z.literal('comment'), message: z.string().min(1), items: z.record(z.string().regex(/^commentitem\[[^\[\]]+\]$/), z.string()).optional() }),
    z.strictObject({ action: z.literal('recommend') }), z.strictObject({ action: z.literal('subtract') }),
]);
const input = { account: accountInput, target: z.union([postInput, threadInput]), choice: choiceInput };
const threadView = z.object({ ok: z.literal(1), type: z.literal('thread'), schema: z.int().min(3), uid: wireId,
    thread: z.object({ tid: wireId, fid: wireId }), posts: z.array(z.unknown()).optional() });
const postIdentity = z.object({ pid: wireId, authorid: z.unknown() });
const readOnly = { readOnlyHint: true, openWorldHint: true };
function threadURL(origin, { threadId, page }) {
    const url = new URL('/forum.php', origin);
    url.search = new URLSearchParams({ mod: 'viewthread', tid: threadId, ...(page !== undefined && { page: String(page) }) }).toString();
    return url;
}
function resultTarget({ boardId, threadId, ...target }) {
    return { boardId, threadId, ...('postId' in target && { postId: target.postId, memberId: target.memberId }) };
}
function isEffect(address, request) {
    return request.effect === true || request.method !== 'GET' ||
        (address.pathname === '/forum.php' && address.searchParams.get('action') === 'recommend');
}
function reviewEffectKey(address, request) {
    const query = new URLSearchParams(address.search);
    query.delete('hash');
    query.sort();
    const fields = new URLSearchParams(request.body);
    fields.delete('formhash');
    fields.sort();
    return JSON.stringify([request.method, address.pathname, [...query], [...fields]]);
}
function decoded(body) {
    try {
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
async function targetMatches(served, url, uid, target) {
    if (!served)
        return undefined;
    const structured = threadView.safeParse(decoded(served.body));
    if (structured.success) {
        const { thread, posts } = structured.data;
        if (structured.data.uid !== uid || thread.tid !== target.threadId || thread.fid !== target.boardId)
            return false;
        if (!('postId' in target))
            return true;
        const selected = posts?.flatMap(post => {
            const identity = postIdentity.safeParse(post);
            return identity.success && identity.data.pid === target.postId ? [identity.data] : [];
        });
        return selected?.length === 1 && wireId.safeParse(selected[0].authorid).data === target.memberId;
    }
    // Use the SDK's public native parser on the same captured response, without another forum request.
    const client = createForumClient({ origin: url.origin, transport: { async request(requested) {
                if (requested !== served.url)
                    throw new Error('Native target response does not match the reviewed URL.');
                return served.response;
            } } });
    const observed = await client.readThread(url.href, { representation: 'native' });
    if (observed.kind !== 'thread')
        return undefined;
    const { thread, account } = observed;
    const board = thread.parent && URL.parse(thread.parent.url);
    if (account.kind !== 'member' || account.id !== uid || thread.id !== target.threadId || board?.origin !== url.origin ||
        board.searchParams.get('fid') !== target.boardId)
        return false;
    return !('postId' in target) || thread.posts.filter(({ id }) => id === target.postId).length === 1 &&
        thread.posts.find(({ id }) => id === target.postId)?.authorId === target.memberId;
}
async function verifyTarget(options, uid, target, signal) {
    const session = options.session();
    if (!session)
        return false;
    const thread = threadURL(options.origin, target);
    const structured = new URL(thread);
    structured.searchParams.set('tsdmapp', 'json');
    for (const { href } of [structured, thread]) {
        if (signal.aborted || options.session()?.continuity !== session.continuity)
            return false;
        try {
            const response = await options.transport.request(href, { method: 'GET', effect: false, fresh: true, session });
            if (response.url !== href || response.redirect !== 'none')
                return false;
            if (response.status !== 200)
                return false;
            const matches = await targetMatches({ url: href, body: response.body, response }, thread, uid, target);
            if (matches !== undefined)
                return matches;
        }
        catch {
            return false;
        }
    }
    return false;
}
function readClient(options, signal) {
    return createActivityClient({ ...options, transport: { request(url, request) {
                const address = new URL(url);
                if (signal.aborted || isEffect(address, request))
                    throw new Error('Feedback read cannot dispatch an effect.');
                const headers = address.searchParams.get('inajax') === '1' ? { 'X-Requested-With': 'XMLHttpRequest' } : undefined;
                const forwarded = { ...request, headers };
                return options.transport.request(url, forwarded);
            } } });
}
async function ratings(client, uid, { threadId, postId }) {
    const observed = await client.readActivity({ view: 'ratings', threadId, postId });
    return observed.kind === 'ratings' && observed.viewerId === uid && observed.target.threadId === threadId &&
        'postId' in observed.target && observed.target.postId === postId ? observed : undefined;
}
function matchingRows(observed, uid, creditId, score) {
    return observed.rows.filter(row => row.memberId === uid && row.credit.id === creditId && row.score === score).length;
}
function effectResult(effect, destination, action) {
    switch (effect.kind) {
        case 'accepted': return { status: 'accepted', ...('delta' in effect && { delta: effect.delta }),
            ...('index' in effect && { index: effect.index }) };
        case 'handoff': return { status: 'browser-handoff', destination, effect: 'unknown' };
        case 'redrawn': return { status: 'redrawn', destination };
        case 'unknown': return { status: 'unknown', ...((action === 'rate' || action === 'comment') && { nextStep: 'read_forum_activity_history' }) };
        default: return { status: effect.kind };
    }
}
function offeredScores(prepared, intent) {
    if (intent.action !== 'rate')
        return true;
    return Object.entries(intent.scores).every(([name, value]) => {
        const choice = prepared.rating?.find(item => item.name === name);
        return choice && (value === 0 || !choice.choices?.length || choice.choices.includes(value));
    });
}
function ordered(fields) { return Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))); }
export function registerForumFeedbackTools(server, access, config, withCreditEffect) {
    const review = createEffectReview(createActivityClient, { isEffect, effectKey: reviewEffectKey });
    const withAttempt = createReviewedAttempts(access, config, 'forum-feedback');
    async function run(account, target, intent, request, confirmation) {
        const operation = intent.action;
        const identity = { ...resultTarget(target), action: operation };
        const evaluation = operation === 'recommend' || operation === 'subtract';
        const post = 'postId' in target ? target : undefined;
        if (evaluation === Boolean(post))
            return { status: 'invalid_target', ...identity };
        const choice = intent.action === 'rate' ? { ...intent, scores: ordered(intent.scores) } :
            intent.action === 'comment' && intent.items ? { ...intent, items: ordered(intent.items) } : intent;
        async function perform(options, uid, generation, dispatch, marker, guard) {
            const thread = threadURL(options.origin, target);
            const destination = 'postId' in target ? `${thread.href}#pid${target.postId}` : thread.href;
            return review(options, uid, { account, operation, target: identity, input: { target, choice }, confirmation, signal: request.signal }, async ({ client, reads }) => {
                if (confirmation && marker && choice.action === 'rate') {
                    const observed = await ratings(client, uid, marker);
                    if (observed)
                        marker.matchingRows = Object.entries(choice.scores).filter(([, score]) => score !== 0)
                            .map(([name, score]) => ({ creditId: name.slice(5), score, before: matchingRows(observed, uid, name.slice(5), score) }));
                }
                const sdkTarget = evaluation ? { action: operation, threadURL: thread.href }
                    : post && { action: operation, threadURL: thread.href, postId: post.postId };
                if (!sdkTarget)
                    return { status: 'stop', result: { status: 'invalid_target' } };
                const opened = await client.prepareActivity(sdkTarget);
                const served = reads.findLast(({ url }) => {
                    const address = new URL(url);
                    address.searchParams.delete('tsdmapp');
                    return address.href === thread.href;
                });
                const matches = await targetMatches(served, thread, uid, target);
                if (matches === false)
                    return { status: 'stop', result: { status: 'invalid_target' } };
                if (opened.kind !== 'prepared')
                    return { status: 'stop', result: opened.kind === 'handoff'
                            ? { status: 'browser-handoff', destination, effect: 'not_dispatched' } : { status: opened.kind } };
                if (matches !== true)
                    return { status: 'stop', result: { status: 'invalid_target' } };
                if (!offeredScores(opened.prepared, choice))
                    return { status: 'stop', result: { status: 'invalid' } };
                const { target: _target, ...terms } = opened.prepared;
                return { status: 'ready', terms, async submit() {
                        const effect = await client.submitActivity(opened.prepared, choice);
                        if (guard?.dispatched && (effect.kind === 'accepted' || effect.kind === 'refused'))
                            guard.settle();
                        return effectResult(effect, destination, operation);
                    } };
            }, { generation, dispatch, credentialProof: options.readEffectCredentialProof, ...(marker && guard && { effectTransport: guard.transport(marker) }) });
        }
        if ('postId' in target && operation === 'rate') {
            const marker = { kind: 'post-rating', boardId: target.boardId, threadId: target.threadId,
                postId: target.postId, memberId: target.memberId };
            return withCreditEffect(access, { account, request, async onPending(options, uid, pending) {
                    if (pending.kind !== 'post-rating' || pending.boardId !== marker.boardId || pending.threadId !== marker.threadId ||
                        pending.postId !== marker.postId || pending.memberId !== marker.memberId || !pending.matchingRows?.length)
                        return;
                    if (!await verifyTarget(options, uid, target, request.signal))
                        return;
                    const observed = await ratings(readClient(options, request.signal), uid, target);
                    if (observed && pending.matchingRows.every(({ creditId, score, before }) => matchingRows(observed, uid, creditId, score) > before)) {
                        return { settled: true, result: { status: 'rating_observed', account, uid, ...identity, effect: 'not_dispatched' } };
                    }
                } }, (options, uid, guard) => perform(options, uid, guard.ratingRevision(marker), () => { }, marker, guard));
        }
        const targetKey = JSON.stringify([evaluation ? 'evaluation' : operation, target.threadId, 'postId' in target ? target.postId : null]);
        return withAttempt(account, targetKey, identity, request, async (generation, dispatch) => access.withVerifiedAccount(account, (options, uid) => perform(options, uid, generation, dispatch)));
    }
    server.registerTool('review_forum_feedback', {
        description: 'Review a rating, report, comment or offered recommendation on the exact forum target. Returns a short-lived confirmation.',
        annotations: readOnly, inputSchema: input,
    }, async ({ account, target, choice }, request) => specialResult(await run(account, target, choice, request)));
    server.registerTool('submit_forum_feedback', {
        description: 'Send one unchanged feedback choice after deliberate confirmation. Read ratings or comments independently if acknowledgement is lost.',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        inputSchema: { ...input, ...specialAuthorization },
    }, async ({ account, target, choice, confirm, confirmation }, request) => specialResult(confirm === true && confirmation
        ? await run(account, target, choice, request, confirmation) : { status: 'confirmation_required' }));
}
