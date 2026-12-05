import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

export const threadId = '84';
export type OfferId = '511' | '512' | '513' | '514' | '515' | '516' | '517' | '518';
export type Buyer = 'A' | 'B';
type Offer = { price: number | null; credit?: string };
type Payment = { actor: Buyer; threadId: typeof threadId; aid: OfferId; price: number };
export const offers: Record<OfferId, Offer> = {
  '511': { price: 12 }, '512': { price: 12 }, '513': { price: 9 }, '514': { price: 8 },
  '515': { price: 8, credit: '威望' }, '516': { price: 10 }, '517': { price: null }, '518': { price: 8 },
};
function isOfferId(aid: string | null): aid is OfferId {
  return aid !== null && Object.hasOwn(offers, aid);
}

export const initialWallets = { A: 30, B: 80 };
const html = (text: string) => text.replaceAll('&', '&amp;');
const quotePath = (aid: OfferId) => `/forum.php?mod=misc&action=attachpay&aid=${aid}&tid=${threadId}`;
const source = `/forum.php?mod=viewthread&tid=${threadId}`;
const memberMarker = (uid: string) => `<script>var discuz_uid = '${uid}';</script>`;

export function createSellerFixture() {
  const wallets = { ...initialWallets };
  const access = { A: new Set<OfferId>(['518']), B: new Set<OfferId>() };
  const formHashes = new Map<string | null, { aid: OfferId; formhash: string; price: number | null }>();
  const offerIds = Object.keys(offers).filter(isOfferId);
  const prices = new Map(offerIds.map((id) => [id, offers[id].price]));
  const payments: Payment[] = [];
  const privateValues: string[] = [];
  let preflightChange: { aid: OfferId; price: number; remaining: number } | undefined;
  let hold: { aid: OfferId; entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  let loss: { aid: OfferId; interruptReadback: boolean } | undefined;
  let interruptReadback = false;

  function signed(aid: OfferId, uid: string) {
    const secret = randomBytes(10).toString('hex');
    const value = btoa(`${aid}|${secret}|1700000000|${uid}|${threadId}`);
    privateValues.push(value);
    return `/forum.php?mod=attachment&aid=${encodeURIComponent(value)}`;
  }
  const filename = (id: OfferId) => `fixture-${id}.txt`;
  const row = (id: OfferId, href: string, available: boolean) => `<dl class="tattl"><dd><p class="attnm"><a${available ? ` id="aid${id}"` : ''} href="${html(href)}">${filename(id)}</a></p></dd></dl>`;

  async function handleRoute({ request, url, response, actor, uid, session, record, answer }: ForumRoute) {
    if (actor !== 'A' && actor !== 'B') return false;
    const q = url.searchParams;
    if (url.pathname === '/home.php' && q.get('ac') === 'credit' && q.get('op') === 'base') {
      record('seller-wallet', { tsb: wallets[actor] });
      answer({ ok: 1, uid, type: 'credit_base', schema: 52, timeoffset: 8, logs: [], total: { value: 999 },
        credits: [{ id: 7, title: '天使币', value: wallets[actor] }] });
      return true;
    }
    if (url.pathname !== '/forum.php') return false;
    if (q.get('mod') === 'attachment' || q.get('action') === 'attachcredit') {
      record('attachment-delivery');
      answer({ ok: 0 }, 403);
      return true;
    }
    if (q.get('tid') !== threadId) return false;
    if (q.get('mod') === 'viewthread') {
      const unlocked = [...access[actor]].sort();
      record('seller-thread', { threadId, unlocked, ...(interruptReadback && { responseLost: true }) });
      if (interruptReadback) {
        interruptReadback = false;
        response.destroy();
        return true;
      }
      answer({ ok: 1, type: 'thread', schema: 23, uid, thread: { tid: threadId }, posts: [{
        body_html: offerIds.map((aid) => row(aid, access[actor].has(aid) ? signed(aid, uid) : quotePath(aid), access[actor].has(aid))).join(''),
      }] });
      return true;
    }
    if (q.get('action') !== 'attachpay') return false;
    if (request.method === 'GET') {
      const aid = q.get('aid');
      if (!isOfferId(aid)) return false;
      if (preflightChange?.aid === aid && preflightChange.remaining-- === 0) {
        prices.set(aid, preflightChange.price);
        preflightChange = undefined;
      }
      const price = prices.get(aid) ?? null;
      const formhash = randomBytes(12).toString('hex');
      privateValues.push(formhash);
      formHashes.set(session, { aid, formhash, price });
      record('seller-offer', { threadId, aid, price, ...(offers[aid].credit && { nativeCredit: offers[aid].credit }) });
      answer(`${memberMarker(uid)}<div id="um"></div><form id="attachpayform" method="post" action="${html(`/forum.php?mod=misc&action=attachpay&tid=${threadId}`)}">
<h3><em>购买附件</em></h3><input type="hidden" name="aid" value="${aid}"><input type="hidden" name="formhash" value="${formhash}">
<input type="hidden" name="referer" value="${html(source)}"><table><tr><td>售价(${offers[aid].credit ?? '天使币'})</td><td>${price ?? 'unknown'}</td></tr></table>
<input name="buyall" type="checkbox"><button name="paysubmit" value="true" type="submit">购买附件</button></form>`);
      return true;
    }
    if (request.method !== 'POST') return false;
    const form = new URLSearchParams((await Array.fromAsync(request)).join(''));
    const aid = form.get('aid');
    const proof = formHashes.get(session);
    formHashes.delete(session);
    const exactForm = proof !== undefined && proof.aid === aid && proof.formhash === form.get('formhash') && form.get('referer') === source &&
      form.get('paysubmit') === 'true' && [...form.keys()].sort().join(',') === 'aid,formhash,paysubmit,referer';
    if (!exactForm || !isOfferId(aid) || proof.price === null || access[actor].has(aid) ||
        proof.price !== prices.get(aid) || wallets[actor] < proof.price) {
      record('seller-payment', { threadId, aid, exactForm, outcome: 'refused' });
      answer({ ok: 0 }, 403);
      return true;
    }
    const lost = loss?.aid === aid;
    if (lost && loss) {
      interruptReadback = loss.interruptReadback;
      loss = undefined;
    }
    record('seller-payment', { threadId, aid, exactForm, outcome: lost ? 'response-lost' : 'acknowledged' });
    if (hold && hold.aid === aid) {
      const paused = hold;
      hold = undefined;
      paused.entered.resolve();
      await paused.released.promise;
    }
    wallets[actor] -= proof.price;
    access[actor].add(aid);
    payments.push({ actor, threadId, aid, price: proof.price });
    if (lost) response.destroy();
    else answer(`<div id="messagetext"><p class="alert_info">附件购买成功，开始下载“${filename(aid)}”</p><p class="alert_btnleft"><a href="${html(signed(aid, uid))}">继续</a></p></div>`);
    return true;
  }

  return {
    handleRoute, privateValues,
    changeAtPreflight(aid: OfferId, price: number) { preflightChange = { aid, price, remaining: 1 }; },
    losePaymentResponse(aid: OfferId, { interruptReadback = false } = {}) { loss = { aid, interruptReadback }; },
    holdPayment(aid: OfferId) {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      hold = { aid, entered, released };
      return { entered: entered.promise, release: released.resolve };
    },
    snapshot() { return { wallets: { ...wallets }, access: { A: [...access.A].sort(), B: [...access.B].sort() },
      payments: [...payments], prices: Object.fromEntries(prices) }; },
  };
}
