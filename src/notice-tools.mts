import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createAccountClient, createNoticeClient, type UnreadNoticePoll } from 'tsdm-sdk';
import { z } from 'zod';
import { forumRedirectStatuses, type createAccountAccess } from './forum-session.mjs';
import type { ReadHandoffs } from './read-handoff.mjs';

const accountInput = z.string().optional().describe('Select an account returned by list_approved_accounts.');
const pollPolicy = z.enum(['regular', 'quiet-required', 'quiet-with-fallback']).default('regular')
  .describe('Quiet with fallback authorizes switching to regular polling on qualified first-page unavailability.');
const maxPagesInput = z.int().positive().optional().describe('Maximum number of forum pages to read. Defaults to ten.');

function scope({ window, accountCoverage, stop, forumUnreadCount, nextSince }: UnreadNoticePoll) {
  return { window, accountCoverage, stop, forumUnreadCount, nextSince };
}

function reply(data: Record<string, unknown> & { status: string }): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(!['ok', 'cleared'].includes(data.status) && { isError: true }) };
}

export function registerNoticeTools(server: McpServer, accountAccess: Pick<ReturnType<typeof createAccountAccess>, 'withVerifiedAccount' | 'readNoticeSessionProof'>, handoffRead: ReadHandoffs) {
  server.registerTool('scan_unread_notices', {
    description: 'Read unread notices for the selected account without marking any read. Keep nextSince in the requesting harness.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      account: accountInput,
      since: z.int().nonnegative().default(0).describe('Inclusive Unix time in seconds. Use the last nextSince for this account.'),
      maxPages: maxPagesInput,
      policy: pollPolicy,
      challengeHandoff: z.boolean().optional().describe('Offer a browser handoff to a participating harness after a qualified challenge.'),
    },
  }, async ({ account, since, maxPages, challengeHandoff, policy }, { signal }) => {
    const result = await accountAccess.withVerifiedAccount(account,
      (verified, uid, _reportWrongAccount, capture) => handoffRead(challengeHandoff, verified, capture, async (options, resumePolicy) => {
        const notices = createNoticeClient({ ...options, transport: {
          async request(url, request) {
            if (signal.aborted || request.method !== 'GET' || request.effect) throw new Error('Notice scan cannot dispatch a write.');
            const response = await options.transport.request(url, request);
            return forumRedirectStatuses.has(response.status) ? { ...response, redirect: 'opaque' } : response;
          },
        } });
        const poll = await notices.pollUnreadNotices({ since, maxPages, coverage: 'account', policy: resumePolicy ?? policy });
        const rows = poll.rows.map(({ id, dateline, type, authorId, body, postDestinations }) =>
          ({ id, dateline, type, authorId, body, postDestinations }));
        return { status: poll.window === 'unknown' ? 'scan_unavailable' : 'ok', account, uid, rows, ...scope(poll), route: poll.route,
          ...(poll.diagnostics && { diagnostics: poll.diagnostics }) };
      }));
    return reply('route' in result ? result : { ...result, route: 'none' });
  });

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
      const session = options.session();
      const sessionProof = await accountAccess.readNoticeSessionProof(account, options);
      const notices = createNoticeClient(options);
      const poll = await notices.pollUnreadNotices({ since: 0, maxPages, coverage: 'account' });
      const details = { account, uid, ...scope(poll) };
      if (signal.aborted || poll.accountCoverage !== 'exhausted') return { status: 'not-dispatched', ...details };

      // The SDK proof is local to this client. Recheck the live member and credentials before using it.
      const identity = await createAccountClient({ ...options, session: () => options.session()?.continuity ?? null }).readIdentity();
      const sameSession = sessionProof !== undefined && options.session() === session &&
        await accountAccess.readNoticeSessionProof(account, options) === sessionProof;
      if (signal.aborted) return { status: 'not-dispatched', ...details };
      if (!sameSession || identity.kind !== 'member' || identity.id !== uid) {
        const reason = !sameSession || identity.kind === 'member' || identity.kind === 'guest' ? 'session-changed' : 'identity_unverified';
        return { status: 'not-dispatched', ...details, reason };
      }
      const effect = await notices.acknowledgeAllUnreadNotices(poll);
      return { status: effect.kind, ...details };
    });
    return reply(result);
  });
}
