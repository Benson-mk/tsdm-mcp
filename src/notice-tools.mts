import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createNoticeClient, type UnreadNoticePoll } from 'tsdm-sdk';
import { z } from 'zod';
import { forumRedirectStatuses } from './forum-session.mjs';
import type { ReadHandoffs } from './read-handoff.mjs';
import type { VerifiedAccountAccess } from './send-evidence.mjs';

const accountInput = z.string().optional().describe('Select an account returned by list_approved_accounts.');
const maxPagesInput = z.int().positive().optional().describe('Maximum number of forum pages to read. Defaults to ten.');

function scope({ window, accountCoverage, stop, forumUnreadCount, nextSince }: UnreadNoticePoll) {
  return { window, accountCoverage, stop, forumUnreadCount, nextSince };
}

function reply(data: Record<string, unknown> & { status: string }): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(!['ok', 'cleared'].includes(data.status) && { isError: true }) };
}

export function registerNoticeTools(server: McpServer, accountAccess: VerifiedAccountAccess, handoffRead: ReadHandoffs) {
  server.registerTool('scan_unread_notices', {
    description: 'Read unread notices for the selected account without marking any read. Keep nextSince in the requesting harness.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      account: accountInput,
      since: z.int().nonnegative().default(0).describe('Inclusive Unix time in seconds. Use the last nextSince for this account.'),
      maxPages: maxPagesInput,
      challengeHandoff: z.boolean().optional().describe('Offer a browser handoff to a participating harness after a qualified challenge.'),
    },
  }, async ({ account, since, maxPages, challengeHandoff }) => reply(await accountAccess.withVerifiedAccount(account,
    (verified, uid, _reportWrongAccount, capture) => handoffRead(challengeHandoff, verified, capture, async (options, resumePolicy) => {
      const notices = createNoticeClient({ ...options, transport: {
        async request(url, request) {
          const response = await options.transport.request(url, request);
          return forumRedirectStatuses.has(response.status) ? { ...response, redirect: 'opaque' } : response;
        },
      } });
      const poll = await notices.pollUnreadNotices({ since, maxPages, coverage: 'account', policy: resumePolicy });
      const rows = poll.rows.map(({ id, dateline, type, authorId, body, postDestinations }) =>
        ({ id, dateline, type, authorId, body, postDestinations }));
      return { status: poll.window === 'unknown' ? 'scan_unavailable' : 'ok', account, uid, rows, ...scope(poll),
        ...(poll.diagnostics && { diagnostics: poll.diagnostics }) };
    }))));

  server.registerTool('mark_unread_notices_read', {
    description: 'After explicit user confirmation, mark all unread notices for the selected account, including older notices outside a previous scan window.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      account: accountInput,
      confirm: z.boolean().optional().describe('Set true only when the member deliberately authorizes marking all notices read.'),
      maxPages: maxPagesInput,
    },
  }, async ({ account, confirm, maxPages }, { signal }) => {
    if (!confirm) return reply({ status: 'confirmation_required', account });
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
      const notices = createNoticeClient(options);
      const poll = await notices.pollUnreadNotices({ since: 0, maxPages, coverage: 'account' });
      // The acknowledgement proof belongs to this poll object, SDK client and verified session.
      const effect = signal.aborted || poll.accountCoverage !== 'exhausted'
        ? { kind: 'not-dispatched' }
        : await notices.acknowledgeAllUnreadNotices(poll);
      return { status: effect.kind, account, uid, ...scope(poll) };
    });
    return reply(result);
  });
}
