import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMediaClient, type ExternalMediaHandoff } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import { createForumMediaOptions } from './media-transport.mjs';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

const id = z.string().regex(/^[1-9]\d*$/);
const successful = new Set(['delivered', 'external_handoff', 'open_source_post']);

type PrivatePayload = { file: { encoding: 'base64'; base64: string; filename?: string; contentType: string } } |
  { external: Omit<ExternalMediaHandoff, 'kind'> };
type DeliveryOutcome = { summary: AccountBlock; privatePayload?: PrivatePayload };
type DeliveryStatus = 'retrieval_cancelled' | 'delivered' | 'open_source_post' | 'external_handoff' | 'seller_purchase_required' |
  'access_unverified' | 'unquoted_download_charge' | 'retrieval_incomplete';
type SummaryOptions = { delivered?: boolean; access?: 'verified' | 'not-verified'; acknowledgement?: 'not_requested' | 'unknown'; next?: boolean };

function reply(data: AccountBlock, privatePayload?: PrivatePayload): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { ...data, ...privatePayload },
    ...(!successful.has(data.status) && { isError: true }) };
}

export function registerAttachmentDeliveryTools(server: McpServer, accountAccess: VerifiedAccountAccess, privateAttachmentResults: boolean) {
  server.registerTool('deliver_forum_attachment', {
    description: 'Return the exact accessible attachment to this harness or hand off an external destination. Stops at an unquoted download charge.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      account: z.string().optional().describe('Select an approved acting account explicitly.'),
      threadId: id, postId: id, attachmentId: id,
      page: z.int().positive().optional().describe('Thread page that contains the selected post, when known.'),
    },
  }, async ({ account, threadId, postId, attachmentId, page }, { signal }) => {
    const outcome = await accountAccess.withVerifiedAccount(account, async (options, uid): Promise<DeliveryOutcome> => {
      const target = { account, uid, threadId, postId, attachmentId };
      const postURL = new URL(`/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`, options.origin).href;
      const source = new URL(`/forum.php?mod=viewthread&tid=${threadId}`, options.origin);
      if (page !== undefined) source.searchParams.set('page', String(page));
      const thread = await forumClient(options).readThread(source.href, { representation: 'native' });
      const correctThread = thread.kind === 'thread' && thread.thread.id === threadId &&
        thread.account.kind === 'member' && thread.account.id === uid;
      const exactPost = correctThread ? thread.thread.posts.find(({ id }) => id === postId) : undefined;
      const matches = exactPost?.attachments?.filter(({ id }) => id === attachmentId) ?? [];
      if (exactPost?.restriction || matches.length !== 1) {
        return { summary: { status: 'access_unverified', ...target, access: 'not-verified', delivered: false } };
      }

      const summary = (status: DeliveryStatus, { delivered = false, access = 'verified', acknowledgement = 'not_requested', next = false }: SummaryOptions = {}) => ({
        status, ...target, access, acknowledgement,
        debit: acknowledgement === 'unknown' ? 'unverified' : 'not_applicable', delivered, ...(next && { postURL }),
      });
      if (signal.aborted) return { summary: summary('retrieval_cancelled') };
      const client = createMediaClient(createForumMediaOptions(options));
      const transfer = await client.downloadAttachment(matches[0].url);
      if (transfer.kind === 'delivered') {
        return { summary: summary('delivered', { delivered: true }), privatePayload: { file: {
          encoding: 'base64', base64: Buffer.from(transfer.bytes).toString('base64'),
          filename: transfer.filename, contentType: transfer.contentType,
        } } };
      }
      if (transfer.kind === 'external-handoff') {
        if (!privateAttachmentResults) return { summary: summary('open_source_post', { next: true }) };
        const { destination, method, credentials, referrerPolicy, redirect } = transfer;
        return { summary: summary('external_handoff'), privatePayload: { external: { destination, method, credentials, referrerPolicy, redirect } } };
      }
      if (transfer.kind === 'browser-handoff' && transfer.reason === 'purchase') {
        return { summary: summary('seller_purchase_required', { access: 'not-verified', next: true }) };
      }
      if (transfer.kind === 'refused' || transfer.kind === 'session-changed') {
        return { summary: summary('access_unverified', { access: 'not-verified', next: true }) };
      }
      if (transfer.kind === 'credit-required') return { summary: summary('unquoted_download_charge', { next: true }) };
      return { summary: summary('retrieval_incomplete', { acknowledgement: 'unknown', next: true }) };
    });
    return 'status' in outcome ? reply(outcome) : reply(outcome.summary, outcome.privatePayload);
  });
}
