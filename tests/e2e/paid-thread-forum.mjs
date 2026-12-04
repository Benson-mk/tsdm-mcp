import { randomBytes } from 'node:crypto';

const tsb = { id: 7, title: '天使币', unit: '' };
const other = { id: 8, title: '威望', unit: '' };
const prior = { uid: '303', price: 8 };
export const targets = {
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
  const privateValues = [];
  let changedPrice;
  let threadReadsUntilChange;
  let structuredHistory = false;

  async function handleRoute({ request, url, actor, uid, record, answer }) {
    const query = url.searchParams;
    if (!Object.hasOwn(wallets, actor)) return false;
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
    if (['withdraw', 'transfer'].includes(action)) {
      record(action);
      answer({ ok: 0 }, 403);
      return true;
    }
    if (url.pathname !== '/forum.php') return false;
    const threadId = query.get('tid');
    const item = targets[threadId];
    if (!item) return false;
    const { postId, credit } = item;
    let price = item.price;
    if (threadReadsUntilChange === 0) price = changedPrice;
    const access = item.accessible?.includes(actor) ?? false;
    if (query.get('mod') === 'viewthread') {
      if (threadReadsUntilChange > 0) threadReadsUntilChange--;
      record('paid-thread', { threadId, postId, price, access });
      answer({ ok: 1, uid, type: 'thread', schema: 15, thread: { tid: threadId, fid: 7, subject: `Fixture ${threadId}`,
        price, pay: { price, need_pay: Number(!access), payers: item.prior ? 1 : 0 } },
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
      const historyRow = item.prior
        ? `<tr><td><a href="home.php?mod=space&amp;uid=${item.prior.uid}">Fictional buyer C</a></td><td>2026-12-01</td><td>${item.prior.price}</td></tr>`
        : '<tr><td colspan="3">No buyers</td></tr>';
      answer(`<div id="return_pay"><table class="list"><thead><tr><td>用户名</td><td>时间</td><td>${credit.title}</td></tr></thead>${historyRow}</table></div>`);
      return true;
    }
    if (action !== 'pay') return false;
    if (request.method === 'POST') {
      record('payment', { threadId });
      answer({ ok: 0 }, 403);
      return true;
    }
    const spendable = credit.title === tsb.title ? wallets[actor] : 100;
    const quote = price;
    changedPrice = undefined;
    threadReadsUntilChange = undefined;
    const insufficient = spendable < quote;
    record('paid-thread-offer', { threadId, postId, price: quote, refused: insufficient });
    if (insufficient) {
      answer({ ok: 0, uid, error: 'message', form: 'buy', message_key: 'credits_balance_insufficient_and_charge' });
      return true;
    }
    const formhash = randomBytes(12).toString('hex');
    privateValues.push(formhash);
    answer({ ok: 1, uid, type: 'form', schema: 17, form: 'buy', tid: threadId, pid: postId, formhash,
      author: { uid: 33, name: 'Fictional author' }, price: quote, net: quote - 1, balance: spendable - quote, credit,
      submit: { method: 'POST', enctype: 'application/x-www-form-urlencoded',
        url: `${url.origin}/forum.php?mod=misc&action=pay&paysubmit=yes&infloat=yes`,
        fields: { formhash, referer: `${url.origin}/forum.php?mod=viewthread&tid=${threadId}`,
          tid: threadId, handlekey: 'pay', paysubmit: 'true' } }, hook_fields: [], unsupported: [] });
    return true;
  }
  return { handleRoute, privateValues,
    setWallet(actor, balance) { wallets[actor] = balance; },
    changeNextQuote(price) { changedPrice = price; threadReadsUntilChange = 1; },
    useStructuredHistory() { structuredHistory = true; },
    snapshot() { return { walletTsb: { ...wallets }, bankSavings, payments: [], priorBuyer: { threadId: '42', postId: '401', ...prior } }; } };
}
