import { createCreditsClient } from 'tsdm-sdk';
import { z } from 'zod';
const tsb = '天使币';
export const oneTimeCapInput = z.int().nonnegative().optional().describe('User-authorized maximum tsb for this exact purchase request.');
export async function resolvePurchaseCap(accountAccess, account, uid, oneTimeCap) {
    if (oneTimeCap !== undefined)
        return { amount: oneTimeCap, source: 'one_time' };
    if (!accountAccess.readDefaultPurchaseCap)
        throw new Error('Purchase cap configuration is unavailable.');
    const saved = await accountAccess.readDefaultPurchaseCap(account, uid);
    return saved === undefined ? null : { amount: saved, source: 'saved_default' };
}
export function purchaseQuote(price, creditTitle) {
    return { price, credit: creditTitle === tsb ? 'tsb' : creditTitle || null };
}
export function stopForQuote(quote, effectiveCap) {
    if (!quote || !Number.isSafeInteger(quote.price) || quote.price < 0)
        return 'terms_unavailable';
    if (quote.credit === null)
        return 'unknown_credit';
    if (quote.credit !== 'tsb')
        return 'unsupported_credit';
    if (effectiveCap === null)
        return 'cap_required';
    if (quote.price > effectiveCap.amount)
        return 'above_cap';
    return null;
}
export async function readSpendableTsb(options, uid, creditId) {
    const wallet = await createCreditsClient(options).readCreditBalance();
    if (wallet.kind !== 'credit-balance' || wallet.memberId !== uid)
        return null;
    const values = wallet.credits.filter(({ title }) => title === tsb);
    if (values.length !== 1)
        return null;
    const [value] = values;
    return creditId == null || value.id === creditId ? value.value : null;
}
