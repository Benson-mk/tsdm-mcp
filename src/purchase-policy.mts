import { createCreditsClient, type CreditsClientOptions, type CreditValue, type PaidThreadTerms } from 'tsdm-sdk';
import { z } from 'zod';

export type PurchaseCap = { amount: number; source: 'one_time' | 'saved_default' };
export type PurchaseQuote = { price: number; credit: string | null };
export interface PurchaseCapReader {
  readDefaultPurchaseCap?: (account: string | undefined, uid: string) => Promise<number | undefined>;
}

const tsb = '天使币';
export const oneTimeCapInput = z.int().nonnegative().optional().describe('User-authorized maximum tsb for this exact purchase request.');

export async function resolvePurchaseCap(
  accountAccess: PurchaseCapReader, account: string | undefined, uid: string, oneTimeCap: number | undefined,
): Promise<PurchaseCap | null> {
  if (oneTimeCap !== undefined) return { amount: oneTimeCap, source: 'one_time' };
  if (!accountAccess.readDefaultPurchaseCap) throw new Error('Purchase cap configuration is unavailable.');
  const saved = await accountAccess.readDefaultPurchaseCap(account, uid);
  return saved === undefined ? null : { amount: saved, source: 'saved_default' };
}

export function purchaseQuote(price: PaidThreadTerms['price'], creditTitle: string | null): PurchaseQuote {
  return { price, credit: creditTitle === tsb ? 'tsb' : creditTitle || null };
}

export function stopForQuote(quote: PurchaseQuote | null, effectiveCap: PurchaseCap | null) {
  if (!quote || !Number.isSafeInteger(quote.price) || quote.price < 0) return 'terms_unavailable';
  if (quote.credit === null) return 'unknown_credit';
  if (quote.credit !== 'tsb') return 'unsupported_credit';
  if (effectiveCap === null) return 'cap_required';
  if (quote.price > effectiveCap.amount) return 'above_cap';
  return null;
}

export async function readSpendableTsb(options: CreditsClientOptions, uid: string, creditId?: CreditValue['id'] | null) {
  const wallet = await createCreditsClient(options).readCreditBalance();
  if (wallet.kind !== 'credit-balance' || wallet.memberId !== uid) return null;
  const values = wallet.credits.filter(({ title }) => title === tsb);
  if (values.length !== 1) return null;
  const [value] = values;
  return creditId == null || value.id === creditId ? value.value : null;
}
