import { createActivityClient } from 'tsdm-sdk';
import { z } from 'zod';
const id = z.string().regex(/^[1-9]\d*$/);
const wireId = z.union([id, z.int().positive()]).transform(String);
const positivePage = z.int().positive();
const thread = z.strictObject({ boardId: id, threadId: id });
const post = thread.extend({ postId: id, threadPage: positivePage.optional() });
const targetInput = z.discriminatedUnion('view', [
    post.extend({ view: z.literal('ratings') }),
    thread.extend({ view: z.literal('moderation') }),
    thread.extend({ view: z.literal('payments') }),
    thread.extend({ view: z.literal('warnings'), memberId: id }),
    post.extend({ view: z.literal('comments'), page: positivePage }),
]);
const threadEvidence = z.object({ ok: z.literal(1), type: z.literal('thread'), schema: z.int().min(3), uid: wireId,
    thread: z.object({ tid: wireId, fid: wireId }), posts: z.array(z.unknown()).optional() });
const postEvidence = z.object({ pid: wireId, invisible: z.unknown().optional() });
async function checkTarget(options, uid, target, signal) {
    const session = options.session();
    if (!session || signal.aborted)
        return 'session_changed';
    const { threadId, boardId } = target;
    const url = new URL('/forum.php', options.origin);
    url.searchParams.set('mod', 'viewthread');
    url.searchParams.set('tid', threadId);
    if ('threadPage' in target && target.threadPage !== undefined)
        url.searchParams.set('page', String(target.threadPage));
    url.searchParams.set('tsdmapp', 'json');
    url.searchParams.set('nodoc', '1');
    try {
        const response = await options.transport.request(url.href, { method: 'GET', fresh: true, session });
        if (signal.aborted || options.session()?.continuity !== session.continuity)
            return 'session_changed';
        if (response.redirect !== 'none' || response.url !== url.href)
            return 'target_unverified';
        if ([401, 403, 404, 429].includes(response.status))
            return 'refused';
        if (response.status !== 200 || !/json/i.test(response.contentType))
            return 'target_unverified';
        const evidence = threadEvidence.safeParse(JSON.parse(response.body));
        if (!evidence.success)
            return 'target_unverified';
        if (evidence.data.uid !== uid)
            return 'session_changed';
        if (evidence.data.thread.fid !== boardId || evidence.data.thread.tid !== threadId)
            return 'target_unverified';
        if ('postId' in target) {
            const matches = evidence.data.posts?.map((row) => postEvidence.safeParse(row))
                .flatMap((row) => row.success && row.data.pid === target.postId ? [row.data] : []);
            if (matches?.length !== 1)
                return 'target_unverified';
            const { invisible } = matches[0];
            if (invisible !== undefined && invisible !== 0 && invisible !== '0')
                return 'refused';
        }
        return 'verified';
    }
    catch {
        return 'target_unverified';
    }
}
function activityQuery(target) {
    const { view, threadId } = target;
    switch (view) {
        case 'ratings': return { view, threadId, postId: target.postId };
        case 'comments': return { view, threadId, postId: target.postId, page: target.page };
        case 'warnings': return { view, threadId, memberId: target.memberId };
        case 'moderation':
        case 'payments': return { view, threadId };
    }
}
export function registerHistoryTools(server, access) {
    server.registerTool('read_forum_activity_history', {
        description: 'Read visible ratings, moderation history, payments, warnings, or additional comments for an exact forum target.',
        annotations: { readOnlyHint: true, openWorldHint: true },
        inputSchema: { account: z.string().optional().describe('Select an account returned by list_approved_accounts.'), target: targetInput },
    }, async ({ account, target }, { signal }) => {
        const result = await access.withVerifiedAccount(account, async (options, uid) => {
            const identity = { account, uid, target };
            const unavailable = (reason) => ({ status: 'unavailable', ...identity, reason });
            const proof = await checkTarget(options, uid, target, signal);
            if (proof !== 'verified')
                return unavailable(proof);
            const client = createActivityClient({ ...options, transport: {
                    request(url, request) {
                        if (signal.aborted || request.effect || request.method !== 'GET')
                            throw new Error('History reads cannot dispatch an effect.');
                        const headers = new Headers();
                        if (new URL(url).searchParams.get('inajax') === '1')
                            headers.set('X-Requested-With', 'XMLHttpRequest');
                        return options.transport.request(url, { ...request, headers });
                    },
                } });
            const result = await client.readActivity(activityQuery(target));
            if (signal.aborted || result.kind === 'session-changed')
                return unavailable('session_changed');
            if (result.kind === 'refused' || result.kind === 'invalid' || result.kind === 'incomplete')
                return unavailable(result.kind);
            if (result.kind !== target.view || result.viewerId !== uid ||
                (result.kind === 'comments' && target.view === 'comments' && result.page !== target.page))
                return unavailable('invalid');
            const { kind: _view, target: _target, sourceURL: _source, viewerId: _viewer, ...history } = result;
            return { status: 'ok', ...identity, history };
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
            ...(result.status !== 'ok' && { isError: true }) };
    });
}
