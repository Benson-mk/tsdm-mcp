import { createSpecialThreadClient } from 'tsdm-sdk';
import { z } from 'zod';
import { sendAnnotations } from './send-evidence.mjs';
import { createSpecialWorkflow, specialAuthorization, specialCreationResult, specialResult } from './special-review.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const account = z.string().optional().describe('Select an account returned by list_approved_accounts.');
const board = { account, boardId: id };
const readOnly = { readOnlyHint: true, openWorldHint: true };
const draft = z.strictObject({ ...board, subject: z.string().min(1), message: z.string().min(1), categoryId: id.optional(),
    affirmative: z.string().min(1), negative: z.string().min(1), endsAt: z.string().optional(), umpire: z.string().trim().optional() });
const thread = z.strictObject({ ...board, threadId: id, page: z.int().positive().optional() });
const stand = z.union([z.literal(1), z.literal(2)]);
const vote = thread.extend({ selection: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('side'), stand }),
        z.strictObject({ kind: z.literal('debater'), postId: id }),
    ]) });
const wireId = z.union([id, z.int().positive()]).transform(String);
const tally = z.union([z.int().nonnegative(), z.string().regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(z.int())]);
const flag = z.union([z.literal(0), z.literal(1), z.literal('0'), z.literal('1'), z.boolean()]).transform((value) => value === 1 || value === '1' || value === true);
const debateView = z.looseObject({ ok: z.literal(1), type: z.literal('thread'), schema: z.int().min(15), uid: wireId,
    thread: z.object({ tid: wireId, fid: wireId, special: wireId }),
    special: z.looseObject({ type: z.literal('debate'), affirmpoint: z.string(), negapoint: z.string(),
        endtime: tally.nullish(), ended: flag, umpire: z.string().nullish(), voted: flag.nullish(),
        affirmvotes: tally.nullish(), negavotes: tally.nullish(), vote: z.looseObject({}).nullish(), vote_post: z.looseObject({}).nullish() }),
    posts: z.array(z.unknown()).optional(),
});
const debateReply = z.object({ pid: wireId, authorid: wireId, stand: tally.pipe(stand), anonymous: flag.optional(),
    invisible: z.union([z.int(), z.string().regex(/^-?\d+$/).transform(Number)]).optional() });
const control = z.object({ name: z.string(), value: z.string().optional(), disabled: z.unknown().optional(), readonly: z.unknown().optional() });
const editor = z.looseObject({ debate: z.looseObject({ inputs: z.array(control) }) });
const charge = z.object({ amount: z.int().nonnegative(), currency: z.string().trim().min(1).max(40) });
const editorPrice = z.object({ input: z.object({ value: z.unknown().optional(), disabled: z.unknown().optional() }).nullish() });
const enabled = (value) => value === true || value === 1 || value === '1';
const stop = (status, extra) => ({ status: 'stop', result: { status, ...extra } });
function json(body) {
    try {
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
function disclosedCharge(...blocks) {
    for (const block of blocks) {
        for (const [key, value] of Object.entries(block)) {
            if (value == null || !/^(?:cost|credit_cost|price|charge|fee|tax)$/i.test(key))
                continue;
            if (key === 'price') {
                const price = editorPrice.safeParse(value);
                if (price.success && Object.hasOwn(value, 'input')) {
                    const input = price.data.input;
                    if (!input || enabled(input.disabled) || (input.value === undefined || input.value === '' || input.value === 0 || input.value === '0'))
                        continue;
                }
            }
            const parsed = charge.safeParse(value);
            if (parsed.success && parsed.data.amount === 0)
                continue;
            return { cost: parsed.success ? parsed.data : null, ...(parsed.success ? {} : { reason: 'unverified_cost_terms' }) };
        }
    }
}
function publication(input) {
    return async ({ client, reads }) => {
        const { boardId, categoryId, subject, message, affirmative, negative, endsAt, umpire } = input;
        const opened = await client.openSpecialThread(boardId, 'debate');
        if (opened.kind === 'browser-handoff')
            return stop(opened.kind, { destination: opened.destination });
        if (opened.kind !== 'post-form')
            return stop(opened.kind);
        const served = reads.findLast(({ url }) => {
            const query = new URL(url).searchParams;
            return query.get('mod') === 'post' && query.get('action') === 'newthread' && query.get('fid') === boardId && query.get('special') === '5';
        });
        if (!served)
            return stop('invalid-response');
        const page = editor.safeParse(json(served.body));
        if (!page.success)
            return stop('invalid-response');
        const costs = disclosedCharge(page.data, page.data.debate);
        if (costs || opened.form.verification.length) {
            const destination = new URL(`/forum.php?mod=post&action=newthread&fid=${boardId}&special=5`, served.url).href;
            return stop('browser-handoff', { destination, ...costs,
                ...(opened.form.verification.length > 0 && { verification: opened.form.verification }) });
        }
        const controls = new Map(page.data.debate.inputs.map((field) => [field.name, field]));
        const editable = (name) => {
            const field = controls.get(name);
            return field !== undefined && !enabled(field.disabled) && !enabled(field.readonly);
        };
        const defaultFor = (name) => {
            const field = controls.get(name);
            return field && !enabled(field.disabled) ? field.value || null : null;
        };
        const defaults = { endsAt: defaultFor('endtime'), umpire: defaultFor('umpire') };
        const terms = { offered: { endsAt: editable('endtime'), umpire: editable('umpire') }, defaults, categories: opened.form.categories, cost: null };
        const selection = { affirmative, negative, endsAt: endsAt ?? defaults.endsAt, umpire: umpire ?? defaults.umpire, categoryId: categoryId ?? null };
        return { status: 'ready', terms, preview: { selection }, async submit() {
                const outcome = await client.createSpecialThread(opened.form, { subject, message, categoryId,
                    settings: { kind: 'debate', affirmative, negative, endsAt, umpire } });
                return outcome.kind === 'uncertain' ? { status: 'unknown', nextStep: 'inspect_forum_debate' } : specialCreationResult(outcome);
            } };
    };
}
function threadURL(origin, { threadId, page }) {
    const url = new URL('/forum.php', origin);
    url.searchParams.set('mod', 'viewthread');
    url.searchParams.set('tid', threadId);
    if (page !== undefined)
        url.searchParams.set('page', String(page));
    return url;
}
function decodeDebate(body, target) {
    const view = debateView.safeParse(json(body));
    if (view.success && view.data.thread.tid === target.threadId && view.data.thread.fid === target.boardId && view.data.thread.special === '5') {
        return view.data;
    }
}
function debateTerms(debate) {
    return { positions: { affirmative: debate.affirmpoint, negative: debate.negapoint },
        endTime: debate.endtime ?? null, umpire: debate.umpire ?? null, ended: debate.ended };
}
function voting(input) {
    return async ({ client, reads }) => {
        const { selection, ...target } = input;
        const offered = await client.prepareSpecialAction(selection.kind === 'side'
            ? { ...target, operation: 'debate-position', stand: selection.stand }
            : { ...target, operation: 'debater-vote', postId: selection.postId });
        if (offered.kind === 'browser-handoff')
            return stop(offered.kind, { destination: offered.destination });
        if (offered.kind !== 'action-form')
            return stop(offered.kind);
        const served = reads.findLast(({ url }) => {
            const address = new URL(url);
            address.searchParams.delete('tsdmapp');
            address.searchParams.delete('nodoc');
            return address.href === threadURL(address.origin, target).href;
        });
        const view = served && decodeDebate(served.body, target);
        if (!view || offered.form.method !== 'GET')
            return stop('invalid-response');
        const offer = selection.kind === 'side' ? view.special.vote : view.special.vote_post;
        const cost = disclosedCharge(view, view.special, offer ?? {});
        if (cost)
            return stop('browser-handoff', { destination: threadURL(served.url, target).href, ...cost });
        let preview = selection;
        let debater;
        if (selection.kind === 'debater') {
            const reply = view.posts?.map((post) => debateReply.safeParse(post))
                .find((post) => post.success && post.data.pid === selection.postId);
            if (!reply?.success || reply.data.anonymous || (reply.data.invisible !== undefined && reply.data.invisible !== 0))
                return stop('refused');
            preview = { ...selection, stand: reply.data.stand };
            debater = { authorId: reply.data.authorid };
        }
        return { status: 'ready', terms: { ...debateTerms(view.special), method: offered.form.method, cost: null,
                ...(debater && { debater }) }, preview: { selection: preview }, async submit() {
                const result = await client.submitSpecialAction(offered.form, {});
                return result.kind === 'uncertain' ? { status: 'unknown', nextStep: 'inspect_forum_debate' } : { status: result.kind };
            } };
    };
}
export function registerDebateTools(server, access, config) {
    const run = createSpecialWorkflow(access, config);
    server.registerTool('review_debate_thread', {
        description: 'Review both debate positions, available settings and disclosed costs for the selected board.', annotations: readOnly, inputSchema: draft,
    }, async ({ account, ...input }, request) => specialResult(await run({ account, target: { boardId: input.boardId },
        operation: 'debate-publish', input, request }, publication(input))));
    server.registerTool('publish_debate_thread', {
        description: 'Publish an exact reviewed debate draft after explicit authorization.', annotations: sendAnnotations, inputSchema: draft.extend(specialAuthorization),
    }, async ({ account, confirmation, confirm, ...input }, request) => specialResult(confirm === true && confirmation
        ? await run({ account, target: { boardId: input.boardId }, operation: 'debate-publish', input, confirmation, request }, publication(input))
        : { status: 'confirmation_required' }));
    server.registerTool('review_debate_vote', {
        description: 'Review a side or an eligible debater’s exact reply in a debate.', annotations: readOnly, inputSchema: vote,
    }, async ({ account, ...input }, request) => specialResult(await run({ account, target: { boardId: input.boardId, threadId: input.threadId },
        operation: 'debate-vote', input, request }, voting(input))));
    server.registerTool('vote_in_debate', {
        description: 'Cast one deliberately authorized vote for the reviewed side or eligible debate reply.',
        annotations: sendAnnotations, inputSchema: vote.extend(specialAuthorization),
    }, async ({ account, confirm, confirmation, ...input }, request) => specialResult(confirm === true && confirmation
        ? await run({ account, target: { boardId: input.boardId, threadId: input.threadId }, operation: 'debate-vote', input, confirmation, request }, voting(input))
        : { status: 'confirmation_required' }));
    server.registerTool('inspect_forum_debate', {
        description: 'Independently read a debate’s positions and current forum-visible voting state.', annotations: readOnly, inputSchema: thread,
    }, async ({ account, ...target }, { signal }) => specialResult(await access.withVerifiedAccount(account, async (options, uid, reportWrongAccount) => {
        const identity = { account, uid, boardId: target.boardId, threadId: target.threadId };
        const session = options.session();
        if (!session || signal.aborted)
            return { status: 'not_dispatched', ...identity };
        const address = threadURL(options.origin, target);
        address.searchParams.set('tsdmapp', 'json');
        address.searchParams.set('nodoc', '1');
        try {
            const response = await options.transport.request(address.href, { method: 'GET', fresh: true, session });
            if (signal.aborted)
                return { status: 'not_dispatched', ...identity };
            if (options.session()?.continuity !== session.continuity)
                return { status: 'session-changed', ...identity };
            if ([401, 403, 429].includes(response.status))
                return { status: 'refused', ...identity };
            if (response.status !== 200 || response.redirect !== 'none' || response.url !== address.href)
                return { status: 'invalid-response', ...identity };
            const view = decodeDebate(response.body, target);
            if (!view)
                return { status: 'invalid-response', ...identity };
            if (view.uid !== uid)
                return { ...identity, ...await reportWrongAccount() };
            const debate = view.special;
            return { status: 'ok', ...identity, debate: { ...debateTerms(debate), affirmativeVotes: debate.affirmvotes ?? null,
                    negativeVotes: debate.negavotes ?? null, viewerVoted: debate.voted ?? null } };
        }
        catch {
            return { status: 'operation_failed', ...identity };
        }
    })));
    server.registerTool('open_debate_side_editor', {
        description: 'Return the native editor for a specific debate side without opening that editor or sending a reply.',
        annotations: readOnly, inputSchema: thread.extend({ stand }),
    }, async ({ account, ...target }, { signal }) => specialResult(await access.withVerifiedAccount(account, async (options, uid) => {
        const identity = { account, uid, boardId: target.boardId, threadId: target.threadId, stand: target.stand };
        if (signal.aborted)
            return { status: 'not_dispatched', ...identity };
        const client = createSpecialThreadClient({ ...options, transport: {
                request(url, request) {
                    if (signal.aborted || request.effect || request.method !== 'GET' || new URL(url).searchParams.get('mod') !== 'viewthread') {
                        throw new Error('Editor handoff can only read the debate thread.');
                    }
                    return options.transport.request(url, request);
                },
            } });
        const offered = await client.prepareSpecialAction({ ...target, operation: 'debate-join' });
        if (signal.aborted)
            return { status: 'not_dispatched', ...identity };
        if (offered.kind !== 'browser-handoff')
            return { status: offered.kind, ...identity };
        const destination = URL.parse(offered.destination);
        if (destination?.href === threadURL(options.origin, target).href)
            return { status: 'side-editor-unavailable', ...identity };
        const expected = { mod: 'post', action: 'reply', fid: target.boardId, tid: target.threadId, stand: String(target.stand) };
        if (!destination || destination.origin !== options.origin || destination.pathname !== '/forum.php' || destination.username ||
            destination.password || destination.hash || destination.searchParams.size !== Object.keys(expected).length ||
            Object.entries(expected).some(([key, value]) => destination.searchParams.get(key) !== value)) {
            return { status: 'invalid-response', ...identity };
        }
        return { status: 'browser-handoff', ...identity, destination: destination.href };
    })));
}
