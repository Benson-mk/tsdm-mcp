import { createForumClient, createMemberClient } from 'tsdm-sdk';
import { z } from 'zod';
const accountInput = z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.');
const kindInput = z.enum(['forum', 'thread']).describe('Use forum for a board favorite.');
const targetIdInput = z.string().regex(/^[1-9]\d*$/).describe('The board or thread ID returned by browsing.');
const readOnly = { readOnlyHint: true, openWorldHint: true };
const saveEffect = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const successful = new Set(['ok', 'added', 'already-saved']);
function favoriteReader({ origin, session, transport }) {
    const verifiedSession = session();
    return createForumClient({ origin, transport: {
            request(url) {
                if (!verifiedSession)
                    throw new Error('Favorite read requires a verified session.');
                return transport.request(url, { method: 'GET', fresh: true, session: verifiedSession });
            },
        } });
}
function favoriteLink(origin, kind, item) {
    const path = kind === 'forum' ? `mod=forumdisplay&fid=${item.targetId}` : `mod=viewthread&tid=${item.targetId}`;
    return { ...item, url: new URL(`/forum.php?${path}`, origin).href };
}
function favoriteWriter({ origin, session, transport }) {
    return createMemberClient({ origin, session: () => session()?.continuity ?? null, transport: {
            request(url, request) {
                const verifiedSession = session();
                if (!verifiedSession || request.session !== verifiedSession.continuity)
                    throw new Error('Favorite write requires the verified session.');
                const options = { ...request, session: verifiedSession };
                if (new URL(url).searchParams.get('inajax') !== '1')
                    return transport.request(url, options);
                const headers = new Headers('headers' in request ? request.headers : undefined);
                headers.set('X-Requested-With', 'XMLHttpRequest');
                const ajax = { ...options, headers };
                return transport.request(url, ajax);
            },
        } });
}
export function registerFavoriteTools(server, accountAccess) {
    async function runVerified(account, run) {
        const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
            const { status, ...details } = await run(options, uid);
            return { status, account, uid, ...details };
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
            ...(!successful.has(result.status) && { isError: true }) };
    }
    const targetInput = { account: accountInput, kind: kindInput, targetId: targetIdInput };
    server.registerTool('save_forum_favorite', {
        description: 'Deliberately save a board or thread for the selected account.',
        annotations: saveEffect, inputSchema: targetInput,
    }, ({ account, kind, targetId }) => runVerified(account, async (options, uid) => {
        const effect = await favoriteWriter(options).addFavorite({ accountId: uid, kind, targetId });
        return { status: effect.kind, kind, targetId, ...('recordId' in effect && { recordId: effect.recordId }) };
    }));
    server.registerTool('list_forum_favorites', {
        description: 'List one page of the selected account’s board or thread favorites.',
        annotations: readOnly, inputSchema: { account: accountInput, kind: kindInput, page: z.int().positive().optional() },
    }, ({ account, kind, page }) => runVerified(account, async (options, uid) => {
        const list = await favoriteReader(options).readFavorites({ accountId: uid, kind, page });
        if (list.kind !== 'favorites')
            return { status: list.kind, kind };
        return { status: 'ok', kind, page: list.page, nextPage: list.nextPage,
            items: list.items.map((item) => favoriteLink(options.origin, kind, item)) };
    }));
    server.registerTool('inspect_forum_favorite', {
        description: 'Check the current favorite state for one exact target and account.',
        annotations: readOnly, inputSchema: targetInput,
    }, ({ account, kind, targetId }, { signal }) => runVerified(account, async (options, uid) => {
        const reader = favoriteReader(options);
        const selection = { kind, targetId };
        const incomplete = { status: 'incomplete', ...selection };
        const records = new Set();
        const targets = new Set();
        let page = 1;
        while (!signal.aborted) {
            const list = await reader.readFavorites({ accountId: uid, kind, page });
            if (list.kind !== 'favorites')
                return { status: list.kind, ...selection };
            for (const { recordId, targetId: listedTarget } of list.items) {
                if (records.has(recordId) || targets.has(listedTarget))
                    return incomplete;
                records.add(recordId);
                targets.add(listedTarget);
            }
            const found = list.items.find((item) => item.targetId === targetId);
            if (found)
                return { status: 'ok', ...selection, present: true, favorite: favoriteLink(options.origin, kind, found) };
            if (list.nextPage === null)
                return { status: 'ok', ...selection, present: false };
            if (list.nextPage <= page)
                return incomplete;
            page = list.nextPage;
        }
        return incomplete;
    }));
}
