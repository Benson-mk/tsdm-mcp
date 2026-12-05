import { createReplyClient } from 'tsdm-sdk';
import { z } from 'zod';
import { sendAnnotations, sendToolResult, withVerifiedSend } from './send-evidence.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
export async function sendReply(options, destination, message) {
    if (!message.trim())
        return { reason: 'empty_message' };
    const client = createReplyClient(options);
    const prepared = await client.prepareReply(destination);
    if (prepared.kind !== 'prepared')
        return { reason: prepared.kind };
    const sent = await client.publishReply(prepared.form, { message });
    if (sent.kind === 'published')
        return { receipt: { status: 'published', postURL: sent.postURL } };
    if (sent.kind === 'moderation' || sent.kind === 'refused')
        return { receipt: { status: sent.kind } };
    return { reason: sent.kind };
}
export function registerReplyTools(server, accountAccess) {
    server.registerTool('reply_to_thread', {
        description: 'Deliberately submit one ordinary reply as the selected approved account.',
        annotations: sendAnnotations,
        inputSchema: {
            account: z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.'),
            boardId: id.describe('Board ID.'),
            threadId: id.describe('Thread ID.'),
            message: z.string().describe('Reply text.'),
        },
    }, async ({ account, boardId, threadId, message }, { signal }) => {
        const result = await withVerifiedSend(accountAccess, { account, target: { boardId, threadId }, signal }, (options) => {
            const destination = new URL(`/forum.php?mod=post&action=reply&fid=${boardId}&tid=${threadId}`, options.origin);
            return sendReply(options, destination.href, message);
        });
        return sendToolResult(result);
    });
}
