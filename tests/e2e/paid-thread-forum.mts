import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

export type Buyer = 'A' | 'B';
export type TargetId = '42' | '43' | '44' | '45' | '46' | '47' | '48' | '49';
export type PaymentOutcome = 'acknowledged' | 'held' | 'dropped' | 'dropped-without-access' | 'acknowledged-with-readback-loss';
type Credit = { id: number; title: string; unit: string };
type Target = { postId: string; price: number | null; credit: Credit; prior?: { uid: string; price: number }; accessible?: Buyer[] };
type Payment = { actor: Buyer; threadId: TargetId; postId: string; debitTsb: number };
type Form = { threadId: TargetId; formhash: string; price: number; number: number };
type Plan = { outcome: PaymentOutcome; held: boolean; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

export function isBuyer(actor: string): actor is Buyer {
  return actor === 'A' || actor === 'B';
}

function isTargetId(value: string | null): value is TargetId {
  return value !== null && Object.hasOwn(targets, value);
}

const tsb = { id: 7, title: '天使币', unit: '' };
const other = { id: 8, title: '威望', unit: '' };
const prior = { uid: '303', price: 8 };
export const targets: Record<TargetId, Target> = {
  '42': { postId: '401', price: 10, prior, credit: tsb },
  '43': { postId: '431', price: 10, credit: tsb },
  '44': { postId: '441', price: 12, credit: tsb },
  '45': { postId: '451', price: 13, credit: tsb },
  '46': { postId: '461', price: 10, credit: other },
  '47': { postId: '471', price: 10, credit: tsb, accessible: ['A'] },
  '48': { postId: '481', price: null, credit: tsb },
  '49': { postId: '491', price: 10, credit: tsb, prior },
};
export const initialWallets = { A: 3, B: 91 };
const bankSavings = { A: 700, B: 800 };

export function createPaidThreadFixture() {
  const wallets = { ...initialWallets };
  const privateValues: string[] = [];
  const payments: Payment[] = [];
  const forms = new Map<string | null, Form>();
  const plans = new Map<Buyer, Plan>();
  const offers = new Map<string, number>();
  let secondOfferPrice: number | undefined;
  const interruptReadback = new Set<Buyer>();
  let changedQuote: { price: number; readsRemaining: number } | undefined;
  let structuredHistory = false;

  async function handleRoute({ request, response, url, actor, session, uid, record, answer }: ForumRoute) {
    const query = url.searchParams;
    if (!isBuyer(actor)) return false;
    if (url.pathname === '/plugin.php' && query.get('action') === 'status' && structuredHistory) {
      record('status', { identity: actor });
      answer({ ok: 1, uid, version: '4.0.0', api: 4, v4: 1, thread_lists: ['payments'], credit_pages: ['credit_base'] });
      return true;
    }
    if (url.pathname === '/home.php' && query.get('ac') === 'credit' && query.get('op') === 'base') {
      record('wallet', { tsb: wallets[actor] });
      answer({ ok: 1, uid, type: 'credit_base', schema: 52, timeoffset: 8, total: { value: 1000 }, logs: [],
        credits: [{ ...tsb, value: wallets[actor] }, { ...other, value: 100 }] });
      return true;
    }
    const action = query.get('action');
    if (action === 'withdraw' || action === 'transfer') {
      record(action);
      answer({ ok: 0 }, 403);
      return true;
    }
    if (url.pathname !== '/forum.php') return false;
    const fields = action === 'pay' && request.method === 'POST'
      ? new URLSearchParams((await Array.fromAsync(request)).join('')) : null;
    const threadId = fields?.get('tid') ?? query.get('tid');
    if (!isTargetId(threadId)) return false;
    const item = targets[threadId];
    const { postId, credit } = item;
    const offerKey = `${session}:${threadId}`;
    let price = secondOfferPrice !== undefined && offers.get(offerKey) === 1 ? secondOfferPrice : item.price;
    if (changedQuote?.readsRemaining === 0) price = changedQuote.price;
    const access = Boolean(item.accessible?.includes(actor) || payments.some((entry) => entry.threadId === threadId && entry.actor === actor));
    if (query.get('mod') === 'viewthread') {
      if (changedQuote && changedQuote.readsRemaining > 0) changedQuote.readsRemaining--;
      const responseLost = interruptReadback.delete(actor);
      record('paid-thread', { threadId, postId, price, access, ...(responseLost && { responseLost }) });
      if (responseLost) {
        response.destroy();
        return true;
      }
      answer({ ok: 1, uid, type: 'thread', schema: 15, thread: { tid: threadId, fid: 7, subject: `Fixture ${threadId}`,
        price, pay: { price, need_pay: Number(!access), payers: Number(Boolean(item.prior)) + payments.filter((entry) => entry.threadId === threadId).length } },
      posts: [{ pid: postId, first: 1, position: 1, ...(access ? { message: 'Accessible opening post' } : { message_reason: 'pay' }) }] });
      return true;
    }
    if (action === 'viewpayments') {
      const representation = query.has('tsdmv') ? 'structured' : 'native';
      record('payment-history', { threadId, representation, priorBuyer: item.prior?.uid ?? null });
      if (representation === 'structured' && structuredHistory) {
        answer({ ok: 1, uid, type: 'payments', schema: 51, tid: threadId, count: 1, logs: [{ uid: prior.uid, username: 'Fictional buyer C', dateline: 1796083200, amount: prior.price }], credit });
        return true;
      }
      const history = [
        ...(item.prior ? [{ ...item.prior, actor: 'C' }] : []),
        ...payments.filter((entry) => entry.threadId === threadId).map((entry) => ({
          uid: entry.actor === 'A' ? '101' : '202', actor: entry.actor, price: entry.debitTsb,
        })),
      ];
      const historyRow = history.map(({ uid, actor, price }) =>
        `<tr><td><a href="home.php?mod=space&amp;uid=${uid}">Fictional buyer ${actor}</a></td><td>2026-12-01</td><td>${price}</td></tr>`,
      ).join('') || '<tr><td colspan="3">No buyers</td></tr>';
      answer(`<div id="return_pay"><table class="list"><thead><tr><td>用户名</td><td>时间</td><td>${credit.title}</td></tr></thead>${historyRow}</table></div>`);
      return true;
    }
    if (action !== 'pay' || price === null) return false;
    if (fields) {
      const form = forms.get(session);
      forms.delete(session);
      const valid = form !== undefined && form.threadId === threadId && form.formhash === fields.get('formhash') &&
        fields.get('paysubmit') === 'true' && fields.get('handlekey') === 'pay' && query.get('paysubmit') === 'yes';
      const planned = plans.get(actor);
      plans.delete(actor);
      const outcome = valid ? planned?.outcome ?? 'acknowledged' : 'invalid-form';
      record('payment', { threadId, postId, outcome, offerNumber: form?.number ?? null, formSessionMatched: Boolean(valid) });
      planned?.arrived.resolve();
      if (planned?.held) await planned.release.promise;
      if (!valid || form.price !== price || wallets[actor] < price || access || planned?.outcome === 'dropped-without-access') {
        if (planned?.outcome === 'dropped-without-access') response.destroy();
        else answer({ ok: 0, uid, type: 'result', schema: 13, kind: 'message', message_key: 'purchase_refused' }, 403);
        return true;
      }
      wallets[actor] -= price;
      payments.push({ actor, threadId, postId, debitTsb: price });
      if (outcome === 'acknowledged-with-readback-loss') interruptReadback.add(actor);
      if (outcome === 'dropped') response.destroy();
      else answer({ ok: 1, uid, type: 'result', schema: 13, kind: 'handle', login: 0, handlekey: 'pay',
        message_key: 'thread_pay_succeed', url: `${url.origin}/forum.php?mod=viewthread&tid=${threadId}` });
      return true;
    }
    const spendable = credit.title === tsb.title ? wallets[actor] : 100;
    const number = (offers.get(offerKey) ?? 0) + 1;
    offers.set(offerKey, number);
    const quote = price;
    changedQuote = undefined;
    const insufficient = spendable < quote;
    record('paid-thread-offer', { threadId, postId, price: quote, refused: insufficient });
    if (insufficient) {
      answer({ ok: 0, uid, error: 'message', form: 'buy', message_key: 'credits_balance_insufficient_and_charge' });
      return true;
    }
    const formhash = randomBytes(12).toString('hex');
    privateValues.push(formhash);
    forms.set(session, { threadId, formhash, price: quote, number });
    answer({ ok: 1, uid, type: 'form', schema: 17, form: 'buy', tid: threadId, pid: postId, formhash,
      author: { uid: 33, name: 'Fictional author' }, price: quote, net: quote - 1, balance: spendable - quote, credit,
      submit: { method: 'POST', enctype: 'application/x-www-form-urlencoded',
        url: `${url.origin}/forum.php?mod=misc&action=pay&paysubmit=yes&infloat=yes`,
        fields: { formhash, referer: `${url.origin}/forum.php?mod=viewthread&tid=${threadId}`,
          tid: threadId, handlekey: 'pay', paysubmit: 'true' } }, hook_fields: [], unsupported: [] });
    return true;
  }
  return { handleRoute, privateValues,
    setWallet(actor: Buyer, balance: number) { wallets[actor] = balance; },
    changeNextQuote(price: number) { changedQuote = { price, readsRemaining: 1 }; },
    changePreflightPrice(value: number) { secondOfferPrice = value; },
    plan(actor: Buyer, outcome: PaymentOutcome, held = false) {
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      plans.set(actor, { outcome, held, arrived, release });
      return { arrived: arrived.promise, release: release.resolve };
    },
    useStructuredHistory() { structuredHistory = true; },
    snapshot() { return { walletTsb: { ...wallets }, bankSavings, payments: structuredClone(payments), priorBuyer: { threadId: '42', postId: '401', ...prior } }; } };
}
