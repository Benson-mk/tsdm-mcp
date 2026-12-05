import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerRequest, ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import { createMediaClient, type PaidAttachmentPurchaseResult, type MediaClientOptions, type PaidAttachmentTarget, type ReplyClientOptions } from 'tsdm-sdk';
import { z } from 'zod';
import { createForumMediaOptions } from './media-transport.mjs';
import { oneTimeCapInput, purchaseQuote, readSpendableTsb, resolvePurchaseCap, stopForQuote,
  type PurchaseCap, type PurchaseQuote } from './purchase-policy.mjs';
import { sendAnnotations, type AccountBlock, type VerifiedAccountAccess } from './send-evidence.mjs';
import type { createAccountAccess } from './forum-session.mjs';

const id = z.string().regex(/^[1-9]\d*$/);
const selection = { account: z.string().optional().describe('Select an approved buyer explicitly.'), threadId: id, attachmentId: id };
const successes = new Set(['purchased', 'already_accessible', 'access_verified', 'locked']);
const kind = 'seller-attachment';
type SellerAccountAccess = VerifiedAccountAccess & Pick<ReturnType<typeof createAccountAccess>, 'readDefaultPurchaseCap' | 'list'>;
type CreditRequest = RequestHandlerExtra<ServerRequest, ServerNotification>;
type CreditGuard = {
  transport(marker: PaidAttachmentTarget & { kind: typeof kind }): ReplyClientOptions['transport'];
  readonly dispatched: boolean;
  settle(): void;
};
type PendingEffect = { kind: string; threadId?: string; attachmentId?: string };
type WithSellerCreditEffect = (
  accountAccess: SellerAccountAccess,
  effect: {
    account: string | undefined;
    request: CreditRequest;
    onPending(options: ReplyClientOptions, uid: string, marker: PendingEffect): Promise<{ settled?: true; result: AccountBlock }>;
  },
  run: (options: ReplyClientOptions, uid: string, guard: CreditGuard) => Promise<AccountBlock>,
) => Promise<AccountBlock>;
type Attempt = Extract<PaidAttachmentPurchaseResult, { kind: 'purchase-attempted' }>;
const sellerMediaOptions: (options: ReplyClientOptions, transport?: ReplyClientOptions['transport']) => MediaClientOptions =
  createForumMediaOptions;
type PurchaseDetails = Partial<Pick<Attempt, 'acknowledgement' | 'access' | 'debit'>> & {
  effectiveCap?: PurchaseCap | null;
  quote?: PurchaseQuote | null;
  previousQuote?: PurchaseQuote;
  spendableTsb?: number;
  shortfallTsb?: number;
  terms?: 'unestablished';
};
type PurchaseStatus = 'already_accessible' | 'cap_configuration_unavailable' | 'terms_unavailable' |
  'unknown_credit' | 'unsupported_credit' | 'cap_required' | 'above_cap' | 'balance_unavailable' | 'insufficient_funds' |
  'changed_offer' | 'purchase_unknown' | 'preflight_unavailable' | 'purchased' | 'refused';

function reply(data: AccountBlock): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(!successes.has(data.status) && { isError: true }) };
}

async function inspect(options: ReplyClientOptions, target: PaidAttachmentTarget) {
  return createMediaClient(sellerMediaOptions(options)).preparePaidAttachmentPurchase(target);
}

export function registerSellerAttachmentTools(server: McpServer, accountAccess: SellerAccountAccess, withCreditEffect: WithSellerCreditEffect) {
  server.registerTool('inspect_seller_attachment_access', {
    description: 'Inspect the exact attachment as the selected account without paying or downloading.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: selection,
  }, async ({ account, ...target }) => reply(await accountAccess.withVerifiedAccount(account, async (options, uid) => {
    const current = await inspect(options, target);
    const status = current.kind === 'already-accessible' ? 'access_verified' : current.kind === 'purchase-ready' ? 'locked' : 'access_unverified';
    return { status, account, uid, ...target, access: status === 'access_verified' ? 'verified' : 'not-verified' };
  })));

  server.registerTool('buy_seller_attachment', {
    description: 'After the member authorizes one seller purchase for this exact attachment and account, pay only if the fresh terms pass the cap and spendable-balance checks.',
    annotations: sendAnnotations,
    inputSchema: {
      ...selection, oneTimeCap: oneTimeCapInput,
      confirm: z.boolean().optional().describe('Set true only after the member authorizes this exact seller purchase.'),
    },
  }, async ({ account, threadId, attachmentId, oneTimeCap, confirm }, request) => {
    const target = { threadId, attachmentId };
    if (!confirm) return reply({ status: 'confirmation_required', account, ...target });
    const result = await withCreditEffect(accountAccess, {
      account, request,
      async onPending(options, uid, marker) {
        const exact = marker.kind === kind && marker.threadId === threadId && marker.attachmentId === attachmentId;
        const current = await inspect(options, target);
        const base = { account, uid, ...target };
        if (current.kind !== 'already-accessible') {
          return { result: { status: 'unknown', ...base, pendingEffect: marker.kind } };
        }
        return exact ? { settled: true, result: { status: 'access_verified', ...base,
          access: 'verified', acknowledgement: 'unknown', debit: 'unverified' } }
          : { result: { status: 'already_accessible', ...base, access: 'verified' } };
      },
    }, async (options, uid, guard) => {
      const outcome = (status: PurchaseStatus, details?: PurchaseDetails) => ({ status, account, uid, ...target, ...details });
      const accessible = () => outcome('already_accessible', { access: 'verified' });
      const client = createMediaClient(sellerMediaOptions(options, guard.transport({ kind, ...target })));
      const prepared = await client.preparePaidAttachmentPurchase(target);
      if (prepared.kind === 'already-accessible') return accessible();
      let effectiveCap: PurchaseCap | null;
      try { effectiveCap = await resolvePurchaseCap(accountAccess, account, uid, oneTimeCap); } catch {
        return outcome('cap_configuration_unavailable');
      }
      if (prepared.kind !== 'purchase-ready') return outcome('terms_unavailable', { quote: null, effectiveCap, terms: 'unestablished' });
      const { review } = prepared;
      const quote = purchaseQuote(review.amount, review.creditType);
      const stop = stopForQuote(quote, effectiveCap);
      if (stop) return outcome(stop, { quote, effectiveCap });
      const spendableTsb = await readSpendableTsb(options, uid);
      if (spendableTsb === null) return outcome('balance_unavailable', { quote, effectiveCap });
      if (spendableTsb < quote.price) {
        const shortfallTsb = quote.price - spendableTsb;
        if (!Number.isSafeInteger(shortfallTsb)) return outcome('balance_unavailable', { quote, effectiveCap });
        return outcome('insufficient_funds', { quote, effectiveCap, spendableTsb, shortfallTsb });
      }
      const purchased = await client.purchasePaidAttachment(review, {
        approved: true, review, attachment: review.attachment, amount: review.amount, creditType: review.creditType,
      });
      if (purchased.kind === 'already-accessible') return accessible();
      if (purchased.kind === 'terms-changed') return outcome('changed_offer', {
        quote: purchaseQuote(purchased.terms.amount, purchased.terms.creditType), effectiveCap, previousQuote: quote,
      });
      if (purchased.kind !== 'purchase-attempted') return outcome(guard.dispatched ? 'purchase_unknown' : 'preflight_unavailable', { quote, effectiveCap });
      const { acknowledgement, access, debit } = purchased;
      if (access === 'verified' || acknowledgement === 'refused') guard.settle();
      const status = acknowledgement === 'acknowledged' && access === 'verified' ? 'purchased'
        : acknowledgement === 'refused' ? 'refused' : 'purchase_unknown';
      return outcome(status, { quote, effectiveCap, spendableTsb, acknowledgement, access, debit });
    });
    return reply(result);
  });
}
