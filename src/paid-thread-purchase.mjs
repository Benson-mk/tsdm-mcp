import { createActivityClient, createTradeClient } from 'tsdm-sdk';
import { purchaseQuote, readSpendableTsb, stopForQuote } from './purchase-policy.mjs';

const insufficient = new Set(['insufficient-balance', 'credits_balance_insufficient', 'credits_balance_insufficient_and_charge']);
const sameOpening = (a, b) => a.threadId === b.threadId && a.postId === b.postId;

async function nativePurchaseCredit(options, uid, threadId) {
  // The native header is the current configured purchase credit. Structured history has a different producer.
  const nativeResponses = new Set();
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

// Assessment does not dispatch. The purchase caller can use the returned SDK client and form
// as evidence for comparison with its own fresh preflight on the same verified session.
export async function assessPaidThread(options, uid, threadId, getCap) {
  const client = createTradeClient(options);
  const opened = await client.readPaidThread(threadId);
  if (opened.kind === 'paid-thread' && opened.thread.access === 'accessible') {
    return { result: { status: 'already_accessible', postId: opened.thread.postId } };
  }
  let effectiveCap;
  try { effectiveCap = await getCap(); } catch {
    return { result: { status: 'cap_configuration_unavailable' } };
  }
  if (opened.kind !== 'paid-thread') return { result: { status: 'terms_unavailable', quote: null, effectiveCap } };
  const target = opened.thread;
  const outcome = (status, quote, extra) => ({ status, postId: target.postId, quote, effectiveCap, ...extra });
  const prepared = await client.preparePaidThread(threadId);
  if (prepared.kind === 'already-accessible' && sameOpening(target, prepared.thread)) {
    return { result: { status: 'already_accessible', postId: target.postId } };
  }
  const form = prepared.kind === 'purchase-form' ? prepared.form : null;
  if (form && (!sameOpening(target, form) || form.terms.price !== target.price)) {
    return { result: outcome('changed_offer', purchaseQuote(form.terms.price, form.terms.credit.name)) };
  }
  if (prepared.kind === 'already-accessible') return { result: outcome('changed_offer', purchaseQuote(target.price, null)) };
  const underfunded = prepared.kind === 'refused' && insufficient.has(prepared.code);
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
  return { result: outcome('eligible', quote, { spendableTsb }), client, form };
}
