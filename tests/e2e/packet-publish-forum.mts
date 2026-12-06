import { randomUUID } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

const editor = '/forum.php?mod=post&action=newthread&fid=7';
const submit = `${editor}&extra=&topicsubmit=yes`;
type Mode = 'normal' | 'refused' | 'moderation' | 'drop';

export function packetPublishForum() {
  const formHash = randomUUID();
  const password = randomUUID();
  const recipients = `Fictional-${randomUUID()}`;
  const draft = { account: 'A', boardId: '7', subject: 'Fictional packet publication', message: 'A packet for the fictional replay.',
    settings: { total: 20, shares: 4, split: 'even', requireReply: true, expiresAfterHours: '6', password, recipients, blessing: 'Fictional blessing' } };
  const wallet = new Map([['A', 90], ['B', 90]]);
  let updateWallet = (_actor: 'A' | 'B', _amount: number) => {};
  let fee = 2;
  let maximum = 10;
  let editorFee: number | undefined;
  let ambiguousFee = false;
  let currencyVisible = true;
  let mode: Mode = 'normal';
  let actualExtra = 0;
  let stored: { uid: string; threadId: string; packetId: string; total: number; shares: number; split: string; requireReply: boolean;
    expiresAfterHours: string; hasPassword: boolean; hasRecipients: boolean; blessing: string; secretsMatched: boolean } | undefined;
  const effects: { actor: string; method: string | undefined; mode: Mode }[] = [];
  let gate: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;

  async function handleRoute({ request, url, answer, record, actor, uid }: ForumRoute) {
    const q = url.searchParams;
    if (url.pathname !== '/forum.php') return false;
    if (q.get('mod') === 'post' && q.get('action') === 'newthread' && q.get('fid') === '7') {
      if (request.method === 'GET' && q.get('specialextra') === 'hongbao' && !q.has('topicsubmit')) {
        if (q.has('tsdmapp')) {
          record('packet-editor-structured');
          answer({ ok: 1, type: 'post', schema: 16, uid: Number(uid), action: 'newthread', fid: 7, tid: 0, pid: 0, first: 1,
            submit: { url: submit, method: 'POST', fields: { formhash: formHash, posttime: '1700000000', wysiwyg: '1',
              topicsubmit: 'true', save: '', special: '127', specialextra: 'hongbao' } },
            subject: { value: '', shown: 1, min: 1, max: 80, unit: 'dstrlen' }, message: { value: '', min: 10, max: 10000, unit: 'bytes' },
            special: { current: 127, specialextra: 'hongbao', sortid: 0 }, price: { input: { name: 'price', value: '0' } },
            options: [{ name: 'usesig', value: '1', type: 'checkbox', checked: 1 }], unsupported: ['threadplugin'],
            ...(editorFee !== undefined && { fee: { amount: editorFee, currency: 'tsb' } }) });
        } else {
          record('packet-editor-native', { fee, maximum, currencyVisible });
          answer(`<html><head><script>var discuz_uid = '${uid}';</script></head><body>
<form method="post" id="postform" action="${submit.replaceAll('&', '&amp;')}">
<input type="hidden" name="formhash" value="${formHash}"><input type="hidden" name="special" value="127"><input type="hidden" name="specialextra" value="hongbao">
<div class="hb-postbox"><label>總金額</label><input name="hb_total" type="number" min="1" step="1">
<div>可用${currencyVisible ? '天使幣' : '積分'} <span class="hb-bal">${wallet.get(actor)}</span></div>
<input name="hb_shares" type="number" max="${maximum}"><label>每份至少 2</label><div class="hb-hint">手續費：${fee}</div>${ambiguousFee ? '<div class="hb-hint">額外手續費：待定</div>' : ''}
<label><input name="hb_split" type="radio" value="1" checked>拼手氣</label><label><input name="hb_split" type="radio" value="2">均分</label>
<input name="hb_cond" type="checkbox" value="1"><input name="hb_password" maxlength="64"><input name="hb_appoint">
<select name="hb_expire"><option value="6">6 hours</option><option value="24" selected>1 day</option></select>
<input name="hb_blessing" maxlength="50" value="Fictional blessing"></div></form></body></html>`);
        }
        return true;
      }
      if (request.method === 'POST' && q.get('topicsubmit') === 'yes' && (actor === 'A' || actor === 'B')) {
        const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
        effects.push({ actor, method: request.method, mode });
        record('packet-publish', { mode });
        const hold = gate;
        gate = undefined;
        hold?.entered.resolve();
        await hold?.released.promise;
        const valid = body.get('formhash') === formHash && body.get('specialextra') === 'hongbao';
        const result = { uid: Number(uid), type: 'result', schema: 13, kind: 'message', login: 0 };
        if (mode === 'refused' || !valid) answer({ ...result, ok: 0, message_key: 'post_subject_toolong' });
        else if (mode === 'moderation') answer({ ...result, ok: 1, message_key: 'post_newthread_mod_succeed' });
        else {
          const total = Number(body.get('hb_total'));
          const nextBalance = (wallet.get(actor) ?? 0) - total - fee - actualExtra;
          wallet.set(actor, nextBalance);
          updateWallet(actor, nextBalance);
          stored = { uid, threadId: actor === 'A' ? '42' : '43', packetId: actor === 'A' ? '77' : '78', total, shares: Number(body.get('hb_shares')), split: body.get('hb_split') === '2' ? 'even' : 'lucky',
            requireReply: body.has('hb_cond'), expiresAfterHours: body.get('hb_expire') ?? '', hasPassword: !!body.get('hb_password'),
            hasRecipients: !!body.get('hb_appoint'), blessing: body.get('hb_blessing') ?? '',
            secretsMatched: body.get('hb_password') === password && body.get('hb_appoint') === recipients };
          if (mode === 'drop') request.socket.destroy();
          else answer({ ...result, ok: 1, kind: 'redirect', url: new URL(`/forum.php?mod=viewthread&tid=${stored.threadId}`, url).href });
        }
        return true;
      }
    }
    if (request.method === 'GET' && q.get('mod') === 'viewthread' && stored && q.get('tid') === stored.threadId) {
      record('packet-thread', { packetId: stored.packetId });
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(uid), formhash: formHash,
        thread: { tid: Number(stored.threadId), fid: 7, special: 127, draft: 0, displayorder: 0, subject: draft.subject, closed: 0, authorid: Number(stored.uid) },
        posts: [{ pid: stored.uid === '101' ? 101 : 102, first: 1, authorid: Number(stored.uid), message: draft.message, invisible: 0 }],
        special: { type: 'hongbao', packetid: Number(stored.packetId), is_sender: Number(uid === stored.uid), sender: { uid: stored.uid },
          total: stored.total, shares: stored.shares, split: stored.split, need_reply: Number(stored.requireReply),
          has_password: Number(stored.hasPassword), appoint: Number(stored.hasRecipients), expire_hours: stored.expiresAfterHours, credit: { title: '天使币' }, status: 'active' } });
      return true;
    }
    return false;
  }
  return { handleRoute, draft, effects, secrets: [formHash, password, recipients], snapshot: () => stored, wallet: () => Object.fromEntries(wallet),
    useWallet(set: typeof updateWallet) { updateWallet = set; for (const actor of ['A', 'B'] as const) set(actor, wallet.get(actor) ?? 0); },
    setFee(value: number) { fee = value; }, setEditorFee(value?: number) { editorFee = value; },
    setAmbiguousFee(value: boolean) { ambiguousFee = value; }, setMaximum(value: number) { maximum = value; }, setCurrencyVisible(value: boolean) { currencyVisible = value; },
    setMode(value: Mode) { mode = value; }, setActualExtra(value: number) { actualExtra = value; },
    holdEffect() {
      const current = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      gate = current;
      return { entered: current.entered.promise, release: () => current.released.resolve() };
    } };
}
