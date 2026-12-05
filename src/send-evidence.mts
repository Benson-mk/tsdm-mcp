import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ReplyClientOptions, ReplyRequest } from 'tsdm-sdk';
import type { createAccountAccess } from './forum-session.mjs';

export const sendAnnotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
};
const success = new Set(['published', 'moderation', 'accepted', 'edited']);

type SendReceipt =
  | { status: 'published' | 'edited'; postURL: string; threadId?: string; postId?: string }
  | { status: 'accepted'; messageId: string | null }
  | { status: 'moderation' }
  | { status: 'refused'; reason?: string };

export type SendEvidence =
  | { receipt: SendReceipt; reason?: never }
  | { reason: string; receipt?: never };

export type AccountBlock = { status: string; account?: string; [guidance: string]: unknown };

export type VerifiedAccountAccess = Pick<ReturnType<typeof createAccountAccess>, 'withVerifiedAccount'>;

type SendTarget = Record<string, string> & { status?: never };
type SendRequest = ReplyRequest & { headers?: ConstructorParameters<typeof Headers>[0] };

// The writer returns a reason for a stop or a receipt supported by its SDK result.
// Current forum reads never enter this path to settle an earlier send.
export async function withVerifiedSend(
  accountAccess: VerifiedAccountAccess,
  { account, target, signal }: { account: string | undefined; target: SendTarget; signal?: AbortSignal },
  send: (options: ReplyClientOptions, uid: string) => Promise<SendEvidence>,
) {
  const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
    let submissionPossible = false;
    const guarded: ReplyClientOptions = { ...options, transport: {
      async request(url, request: SendRequest) {
        if (signal?.aborted) throw new Error('Send was interrupted.');
        if (new URL(url).searchParams.get('inajax') === '1') {
          const headers = new Headers(request.headers);
          headers.set('X-Requested-With', 'XMLHttpRequest');
          request = { ...request, headers };
        }
        if (request.method === 'POST') {
          if (submissionPossible) throw new Error('A submission was already attempted.');
          submissionPossible = true;
        }
        return options.transport.request(url, request);
      },
    } };
    let evidence: SendEvidence;
    try {
      evidence = await send(guarded, uid);
    } catch {
      evidence = { reason: 'operation_failed' };
    }
    const receipt = submissionPossible
      ? evidence.receipt ?? { status: 'unknown' as const }
      : { status: 'not_submitted' as const, reason: evidence.reason ?? 'no_submission' };
    const fields = { status: receipt.status, account, uid, ...target };
    return { data: { ...fields, ...receipt } };
  });
  if (!('status' in result)) return result.data;
  const { status: reason, account: blockedAccount, ...guidance } = result;
  return { status: 'not_submitted' as const, ...(blockedAccount !== undefined && { account: blockedAccount }),
    ...target, reason, ...guidance };
}

export function sendToolResult(data: Record<string, unknown> & { status: string }): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(!success.has(data.status) && { isError: true }) };
}
