import { createActivityClient, createTradeClient, type PaidThread, type PaidThreadForm, type TradeClientOptions } from 'tsdm-sdk';
import { purchaseQuote, readSpendableTsb, stopForQuote, type PurchaseCap, type PurchaseQuote } from './purchase-policy.mjs';

type Opening = Pick<PaidThread, 'threadId' | 'postId'>;
type CapLookup = () => Promise<PurchaseCap | null>;
type AssessmentStop = NonNullable<ReturnType<typeof stopForQuote>> | 'changed_offer' | 'balance_unavailable' | 'insufficient_funds';
type AssessmentDetails = { postId: string; quote: PurchaseQuote; effectiveCap: PurchaseCap | null; spendableTsb?: number; shortfallTsb?: number };
type Assessment =
  | { result: { status: 'eligible' } & AssessmentDetails; form: PaidThreadForm }
  | { result: { status: AssessmentStop } & AssessmentDetails; form?: never }
  | { result: { status: 'already_accessible'; postId: string } | { status: 'cap_configuration_unavailable' }
      | { status: 'terms_unavailable'; quote: null; effectiveCap: PurchaseCap | null }; form?: never };
export type PendingCreditEffect = { kind: string; threadId?: string; postId?: string };
export interface PaidThreadGuard {
  transport(marker: Opening & { kind: 'paid-thread-purchase' }): TradeClientOptions['transport'];
  readonly dispatched: boolean;
  settle(): void;
}

type PaymentAcknowledgement = 'not_submitted' | 'confirmed' | 'already_accessible' | 'refused' | 'unknown';
type PaymentEvidence = { paymentAcknowledgement: PaymentAcknowledgement; verifiedAccess: boolean | null; actualDebitTsb: null };

const insufficient = new Set(['insufficient-balance', 'credits_balance_insufficient', 'credits_balance_insufficient_and_charge']);
const sameOpening = (a: Opening, b: Opening) => a.threadId === b.threadId && a.postId === b.postId;

async function nativePurchaseCredit(options: TradeClientOptions, uid: string, threadId: string) {
  // The native header is the current configured purchase credit. Structured history has a different producer.
  const nativeResponses = new Set<string>();
  const activity = createActivityClient({ ...options, transport: {
    async request(url, request) {
      const response = await options.transport.request(url, request);
      const target = new URL(url);
      if (target.searchParams.get('action') === 'viewpayments' && !target.searchParams.has('tsdmv') &&
          /^\s*</.test(response.body) && /^(?:text\/html|text\/xml|application\/xml|application\/xhtml\+xml)\b/i.test(response.contentType)) {
        nativeResponses.add(response.url);
      }
      return response;
    },
  } });
  const result = await activity.readActivity({ view: 'payments', threadId });
  return result.kind === 'payments' && result.viewerId === uid && result.target.threadId === threadId &&
    nativeResponses.has(result.sourceURL) ? result.credit?.title?.trim() || null : null;
}

// The assessment form is evidence for comparison with fresh preflight on the same verified session.
export async function assessPaidThread(options: TradeClientOptions, uid: string, threadId: string, getCap: CapLookup): Promise<Assessment> {
  const client = createTradeClient(options);
  const opened = await client.readPaidThread(threadId);
  if (opened.kind === 'paid-thread' && opened.thread.access === 'accessible') {
    return { result: { status: 'already_accessible', postId: opened.thread.postId } };
  }
  let effectiveCap: PurchaseCap | null;
  try { effectiveCap = await getCap(); } catch {
    return { result: { status: 'cap_configuration_unavailable' } };
  }
  if (opened.kind !== 'paid-thread') return { result: { status: 'terms_unavailable', quote: null, effectiveCap } };
  const target = opened.thread;
  const outcome = <Status extends AssessmentStop | 'eligible'>(
    status: Status, quote: PurchaseQuote, extra?: Pick<AssessmentDetails, 'spendableTsb' | 'shortfallTsb'>,
  ) => ({ status, postId: target.postId, quote, effectiveCap, ...extra });
  const prepared = await client.preparePaidThread(threadId);
  if (prepared.kind === 'already-accessible' && sameOpening(target, prepared.thread)) {
    return { result: { status: 'already_accessible', postId: target.postId } };
  }
  const form = prepared.kind === 'purchase-form' ? prepared.form : null;
  if (form && (!sameOpening(target, form) || form.terms.price !== target.price)) {
    return { result: outcome('changed_offer', purchaseQuote(form.terms.price, form.terms.credit.name)) };
  }
  if (prepared.kind === 'already-accessible') return { result: outcome('changed_offer', purchaseQuote(target.price, null)) };
  const underfunded = prepared.kind === 'refused' && prepared.code !== undefined && insufficient.has(prepared.code);
  const currency = form ? form.terms.credit.name : underfunded ? await nativePurchaseCredit(options, uid, threadId) : null;
  const quote = purchaseQuote(target.price, currency);
  const stop = stopForQuote(quote, effectiveCap);
  if (stop) return { result: outcome(stop, quote) };

  const spendableTsb = await readSpendableTsb(options, uid, form?.terms.credit.id);
  if (spendableTsb === null) return { result: outcome('balance_unavailable', quote) };
  if (underfunded) {
    const current = await client.readPaidThread(threadId);
    if (current.kind !== 'paid-thread' || !sameOpening(target, current.thread) ||
        current.thread.price !== target.price || current.thread.access !== target.access || spendableTsb >= quote.price) {
      return { result: outcome('changed_offer', quote) };
    }
  }
  if (spendableTsb < quote.price) {
    const shortfallTsb = quote.price - spendableTsb;
    if (!Number.isSafeInteger(shortfallTsb)) return { result: outcome('balance_unavailable', quote) };
    return { result: outcome('insufficient_funds', quote, { spendableTsb, shortfallTsb }) };
  }
  if (!form) return { result: outcome('balance_unavailable', quote) };
  return { result: outcome('eligible', quote, { spendableTsb }), form };
}

const markerKind = 'paid-thread-purchase';
const purchaseEvidence = (paymentAcknowledgement: PaymentAcknowledgement = 'unknown', verifiedAccess: boolean | null = null): PaymentEvidence => ({
  paymentAcknowledgement, verifiedAccess, actualDebitTsb: null,
});

function matchesOffer(original: PaidThreadForm, fresh: PaidThreadForm) {
  return sameOpening(original, fresh) && original.terms.price === fresh.terms.price &&
    original.terms.credit.id === fresh.terms.credit.id && original.terms.credit.name === fresh.terms.credit.name &&
    original.terms.credit.unit === fresh.terms.credit.unit && original.terms.author.id === fresh.terms.author.id &&
    original.terms.authorReceives === fresh.terms.authorReceives;
}

async function observePurchasedOpening(client: ReturnType<typeof createTradeClient>, target: Opening) {
  const outcome = await client.readPaidThread(target.threadId);
  if (outcome.kind === 'paid-thread' && sameOpening(outcome.thread, target)) {
    return outcome.thread.access === 'accessible';
  }
  return null;
}

export async function observePendingPaidThread(
  options: TradeClientOptions, uid: string, account: string | undefined, threadId: string, marker: PendingCreditEffect,
) {
  const client = createTradeClient(options);
  const base = { account, uid, threadId };
  if (marker.kind === markerKind && marker.threadId === threadId && marker.postId) {
    const verifiedAccess = await observePurchasedOpening(client, { threadId, postId: marker.postId });
    return { settled: verifiedAccess === true, result: { status: verifiedAccess === true ? 'access_observed' : 'unknown',
      ...base, postId: marker.postId, ...purchaseEvidence('unknown', verifiedAccess) } };
  }
  const current = await client.readPaidThread(threadId);
  if (current.kind === 'paid-thread' && current.thread.access === 'accessible') {
    return { result: { status: 'already_accessible', ...base, postId: current.thread.postId, ...purchaseEvidence('not_submitted', true) } };
  }
  return { result: { status: 'unknown', ...base, pendingEffect: marker.kind } };
}

export async function buyPaidThread(
  options: TradeClientOptions, uid: string, account: string | undefined, threadId: string, getCap: CapLookup, guard: PaidThreadGuard,
) {
  const assessment = await assessPaidThread(options, uid, threadId, getCap);
  const { status, ...details } = assessment.result;
  const outcome = (status: string, evidence: PaymentEvidence, extra?: { preflightQuote: PurchaseQuote }) => ({ status, account, uid, threadId, ...details, ...evidence, ...extra });
  const stopped = (status: string, access: boolean | null = null, extra?: { preflightQuote: PurchaseQuote }) => outcome(status, purchaseEvidence('not_submitted', access), extra);
  if (status !== 'eligible') return stopped(status, status === 'already_accessible' ? true : null);

  if (!assessment.form) return stopped('preflight_unavailable');
  const marker = { kind: markerKind, threadId, postId: assessment.result.postId } as const;
  const client = createTradeClient({ ...options, transport: guard.transport(marker) });
  const fresh = await client.preparePaidThread(threadId);
  if (fresh.kind === 'already-accessible') return sameOpening(marker, fresh.thread)
    ? stopped('already_accessible', true) : stopped('changed_offer');
  if (fresh.kind !== 'purchase-form') return stopped('preflight_unavailable');
  if (!matchesOffer(assessment.form, fresh.form)) {
    return stopped('changed_offer', null, { preflightQuote: purchaseQuote(fresh.form.terms.price, fresh.form.terms.credit.name) });
  }
  const submitted = await client.confirmPaidThread(fresh.form, true);
  if (!guard.dispatched) return stopped('not_dispatched');
  if (submitted.kind === 'purchased' || submitted.kind === 'already-accessible') {
    guard.settle();
    const acknowledgement = submitted.kind === 'purchased' ? 'confirmed' : 'already_accessible';
    return outcome(submitted.kind === 'purchased' ? 'purchased' : 'already_accessible', purchaseEvidence(acknowledgement, true));
  }
  if (submitted.kind === 'refused') {
    guard.settle();
    return outcome('refused', purchaseEvidence('refused'));
  }
  const verifiedAccess = await observePurchasedOpening(client, marker);
  if (verifiedAccess === true) guard.settle();
  return outcome(verifiedAccess === true ? 'access_observed' : 'unknown', purchaseEvidence('unknown', verifiedAccess));
}
