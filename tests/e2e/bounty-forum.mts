import type { ForumRoute } from './forum.mts';

const editor = '/forum.php?mod=post&action=newthread&fid=7';
const field = (name: string, value: string) => ({ name, value, type: 'text' });
const credit = { id: 2, title: '天使币', unit: '' };
const view = (tid: number) => `/forum.php?mod=viewthread&tid=${tid}`;
const best = (tid: number, pid: string) => `/forum.php?mod=misc&action=bestanswer&tid=${tid}&pid=${pid}&from=&bestanswersubmit=yes`;
const stateFor = (subject: string, message: string, price: number, tid: number) =>
  ({ subject, message, price, opening: tid * 10, winner: null as number | null });

export function createBountyForum() {
  const state = { balance: 80, tax: 0.2, threads: new Map([
    [41, stateFor('Another bounty', 'This opening post includes a fictional reward.', 9, 41)],
    [42, stateFor('An existing bounty', 'This opening post offers a reward.', 11, 42)],
  ]) };
  let editorMode: 'structured' | 'no-credit' | 'native' = 'structured';
  let outcome: 'success' | 'refused' | 'moderation' | 'lost' = 'success';
  let nextId = 43;
  let maximum = 50;
  let hideAwardRead = false;
  let unavailableThread: number | undefined;
  let readbackPriceDelta = 0;
  let awardMethod = 'POST';
  let hold: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  async function handleRoute({ request, url, response, actor, uid, record, answer }: ForumRoute) {
    if (url.pathname !== '/forum.php' || uid === '0') return false;
    const query = url.searchParams;
    const mod = query.get('mod');
    const action = query.get('action');
    if (mod === 'post' && action === 'newthread' && query.get('fid') === '7') {
      if (request.method === 'GET' && query.get('special') === '3') {
        record('bounty-editor', { boardId: '7' });
        if (editorMode === 'native') { answer('<html><form id="postform"></form></html>'); return true; }
        answer({ ok: 1, type: 'post', schema: 16, uid: Number(uid), action: 'newthread', fid: 7, tid: 0, pid: 0, first: 1,
          submit: { url: `${editor}&extra=&topicsubmit=yes`, method: 'POST', fields: {
            formhash: 'fictional-hash', posttime: '1700000000', wysiwyg: '1', topicsubmit: 'true', save: '', special: '3',
          } },
          subject: { value: '', shown: 1, min: 1, max: 80, unit: 'dstrlen' }, message: { value: '', min: 10, max: 10000, unit: 'bytes' },
          special: { current: 3, specialextra: '', sortid: 0 }, options: [],
          reward: { state: 'new', price: null, min: 1, max: maximum, have: state.balance, tax: state.tax,
            ...(editorMode !== 'no-credit' && { credit }), expiration_days: 30, inputs: [field('rewardprice', '1')] },
        });
        return true;
      }
      if (request.method !== 'POST' || query.get('topicsubmit') !== 'yes') return false;
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const price = Number(body.get('rewardprice'));
      record('publish-bounty', { boardId: '7', reward: price });
      const gate = hold;
      hold = undefined;
      gate?.entered.resolve();
      if (gate) await gate.released.promise;
      const receipt = { ok: 1, uid: Number(uid), type: 'result', schema: 13, login: 0 };
      if (outcome === 'refused') {
        answer({ ...receipt, ok: 0, kind: 'message', alert: 'error', message_key: 'post_forum_newthread_nopermission', message: 'Refused' });
        return true;
      }
      if (outcome === 'moderation') {
        answer({ ...receipt, kind: 'message', alert: 'right', message_key: 'post_newthread_mod_succeed', message: 'Pending moderation', url: '' });
        return true;
      }
      const tid = nextId++;
      state.threads.set(tid, stateFor(body.get('subject') ?? '', body.get('message') ?? '', price + readbackPriceDelta, tid));
      state.balance -= price + Math.ceil(price * state.tax);
      if (outcome === 'lost') response.destroy();
      else answer({ ...receipt, kind: 'redirect', url: view(tid) });
      return true;
    }
    const tid = Number(query.get('tid'));
    const thread = state.threads.get(tid);
    if (!thread) return false;
    if (mod === 'viewthread' && request.method === 'GET' && query.get('tsdmapp') === 'json' && query.get('nodoc') === '1') {
      record('read-bounty', { threadId: String(tid) });
      if (unavailableThread === tid) {
        unavailableThread = undefined;
        answer({ ok: 0 });
        return true;
      }
      const reply = thread.opening + 1;
      const canSet = actor === 'A' && thread.winner === null;
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(uid),
        thread: { tid, fid: 7, special: 3, draft: 0, displayorder: 0, subject: thread.subject, closed: 0, authorid: 101 },
        formhash: 'fictional-hash',
        posts: [{ pid: thread.opening, first: 1, authorid: 101, message: thread.message, invisible: 0 },
          { pid: reply, first: 0, authorid: 202, invisible: 0, best: Number(thread.winner === reply) },
          { pid: reply + 1, first: 0, authorid: 202, invisible: 0, best: 0 }],
        special: { type: 'reward', price: thread.price, credit, resolved: Number(thread.winner !== null),
          can_set_best: Number(canSet), set_best: canSet ? { action_template: best(tid, '{pid}'), method: awardMethod,
            fields: { optgroup: '', operation: '', listextra: 'page%3D1', page: '1' }, pids: [reply] } : null,
          bestpost: thread.winner === null ? null : { pid: thread.winner, authorid: 202 },
        },
      });
      return true;
    }
    if (mod === 'misc' && action === 'bestanswer') {
      record('award-bounty', { threadId: String(tid), postId: query.get('pid') });
      const receipt = { ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'message', login: 0 };
      if (outcome === 'refused' || actor !== 'A' || thread.winner !== null || Number(query.get('pid')) !== thread.opening + 1) {
        answer({ ...receipt, ok: 0, message_key: 'reward_cant_operate', alert: 'error', message: 'Selection refused', url: '' });
        return true;
      }
      thread.winner = Number(query.get('pid'));
      if (hideAwardRead) { unavailableThread = tid; hideAwardRead = false; }
      if (outcome === 'lost') response.destroy();
      else answer({ ...receipt, message_key: 'reward_completion', alert: 'info', message: 'Best answer selected' });
      return true;
    }
    return false;
  }
  return { handleRoute, setTax(tax: number) { state.tax = tax; }, setEditorMode(mode: typeof editorMode) { editorMode = mode; },
    hideNextAwardRead() { hideAwardRead = true; },
    setMaximum(value: number) { maximum = value; }, setReadbackPriceDelta(value: number) { readbackPriceDelta = value; },
    setOutcome(next: typeof outcome) { outcome = next; }, setAwardMethod(method: string) { awardMethod = method; },
    holdNextPublication() {
      const gate = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      hold = gate;
      return { entered: gate.entered.promise, release: () => gate.released.resolve() };
    },
    snapshot: () => ({ balance: state.balance, threads: [...state.threads].map(([id, { price, winner }]) => ({ id, price, winner })) }),
  };
}
