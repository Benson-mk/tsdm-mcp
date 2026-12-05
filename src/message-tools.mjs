import { createMessageClient } from 'tsdm-sdk';
import { z } from 'zod';
import { sendAnnotations, sendToolResult, withVerifiedSend } from './send-evidence.mjs';
const accountInput = z.string().optional().describe('Select an approved acting account explicitly.');
const peerInput = z.string().regex(/^[1-9]\d*$/).describe('Exact numeric UID of the other forum member.');
const confirmation = z.boolean().optional().describe('Set true after the member explicitly authorizes the action for this recipient.');
function reply(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
        ...(data.status !== 'ok' && { isError: true }) };
}
export function registerMessageTools(server, accountAccess) {
    server.registerTool('list_private_conversations', {
        description: 'List one-to-one private conversations for the selected account without opening them or clearing the PM prompt.',
        annotations: { readOnlyHint: true, openWorldHint: true },
        inputSchema: { account: accountInput },
    }, async ({ account }) => reply(await accountAccess.withVerifiedAccount(account, async (options, uid) => {
        const list = await createMessageClient(options).listPrivateMessages();
        if (list.kind !== 'private-list')
            return { status: list.kind, account, uid, ...('effect' in list && { effect: list.effect }) };
        const conversations = list.rows.map(({ id, peerId, peerName, preview, unread, timestamp }) => ({ id, peerId, peerName, preview, unread, timestamp }));
        return { status: 'ok', account, uid, closed: list.closed, omittedGroups: list.omittedGroups, conversations };
    })));
    server.registerTool('open_private_conversation', {
        description: 'Deliberately open a conversation with the exact member. The forum may mark its messages read.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        inputSchema: { account: accountInput, peerId: peerInput, confirm: confirmation, page: z.int().positive().optional() },
    }, async ({ account, peerId, page, confirm }, { signal }) => {
        if (!confirm)
            return reply({ status: 'confirmation_required', account, peerId });
        return reply(await accountAccess.withVerifiedAccount(account, async (options, uid) => {
            if (signal.aborted)
                return { status: 'not-dispatched', account, uid, peerId };
            const opened = await createMessageClient(options).openPrivateConversation(peerId, { confirm, page });
            if (opened.kind !== 'conversation')
                return { status: opened.kind, account, uid, peerId,
                    ...('effect' in opened && { effect: opened.effect }) };
            const { effect, peerName, page: servedPage, pages, hasNext, count, messages } = opened;
            return { status: 'ok', account, uid, peerId, effect, peerName, page: servedPage, pages, hasNext, count, messages };
        }));
    });
    server.registerTool('send_private_message', {
        description: 'After the member reviews the recipient and draft, send one private message to that UID. Preparing the send may mark that conversation read.',
        annotations: sendAnnotations,
        inputSchema: { account: accountInput, peerId: peerInput, confirm: confirmation, message: z.string() },
    }, async ({ account, peerId, confirm, message }, { signal }) => {
        if (!confirm)
            return sendToolResult({ status: 'not_submitted', account, peerId, reason: 'confirmation_required' });
        const result = await withVerifiedSend(accountAccess, { account, target: { peerId }, signal }, async (options) => {
            if (!message.trim())
                return { reason: 'empty_message' };
            const client = createMessageClient(options);
            const dialog = await client.openChatDialog(peerId, { confirm });
            if (dialog.kind !== 'chat-dialog')
                return { reason: dialog.kind };
            const sent = await client.sendPrivateMessage(dialog.send, message, { confirm });
            if (sent.kind === 'accepted')
                return { receipt: { status: 'accepted', messageId: sent.messageId } };
            if (sent.kind === 'refused')
                return { receipt: { status: 'refused' } };
            return { reason: sent.kind };
        });
        return sendToolResult(result);
    });
}
