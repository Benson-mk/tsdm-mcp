import { z } from 'zod';
export const bountyCredit = z.object({ id: z.number().int().positive(), title: z.string().trim().min(1), unit: z.string() });
const decimal = /^[1-9]\d*$/;
const id = z.union([z.number().int().positive().transform(String), z.string().regex(decimal)]);
const integer = z.number().int().nonnegative();
const editor = z.object({ ok: z.literal(1), uid: id, type: z.literal('post'), action: z.literal('newthread'), fid: id,
    reward: z.object({ state: z.literal('new'), min: integer, max: integer, have: integer, tax: z.number().nonnegative(),
        credit: bountyCredit, expiration_days: integer.optional() }) });
const thread = z.object({ ok: z.literal(1), type: z.literal('thread'), uid: id,
    thread: z.object({ tid: id, fid: id, special: z.literal(3) }),
    special: z.object({ type: z.literal('reward'), price: z.number().int().positive(), credit: bountyCredit,
        resolved: z.union([z.literal(0), z.literal(1)]), bestpost: z.object({ pid: id }).nullish() }) });
export function parseBountyBody(body) {
    try {
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
export function publicationTerms(data, uid, boardId, reward) {
    const page = editor.safeParse(data);
    if (!page.success || page.data.uid !== uid || page.data.fid !== boardId)
        return;
    const { min, max, have, credit, tax, expiration_days } = page.data.reward;
    const minimum = Math.max(1, min);
    const maximum = max === 0 ? null : max;
    const taxCharge = Math.ceil(reward * tax);
    const total = reward + taxCharge;
    if (!Number.isSafeInteger(total) || (maximum !== null && maximum < minimum))
        return;
    return { reward, credit, minimum, maximum, available: have, taxRate: tax, taxCharge, total, expirationDays: expiration_days ?? null };
}
export function bountyObservation(data, uid, boardId, threadId) {
    const page = thread.safeParse(data);
    if (!page.success || page.data.uid !== uid || page.data.thread.fid !== boardId || page.data.thread.tid !== threadId)
        return;
    const { price, credit, resolved, bestpost } = page.data.special;
    return { reward: price, credit, resolved: resolved === 1, bestPostId: resolved === 1 ? bestpost?.pid ?? null : null };
}
