import type { ForumRoute } from './forum.mts';

const editor = '/forum.php?mod=post&action=newthread&fid=7';
const view = (tid: number) => `/forum.php?mod=viewthread&tid=${tid}`;
const endsAt = '2027-01-19 18:25';
const umpire = 'Fictional Referee';
const affirmative = 'Use the fictional northern site.';
const negative = 'Use the fictional southern site.';
const field = (name: string, value: string, type = 'text') => ({ name, value, type });
const topic = (tid: number, subject = 'Fictional debate', message = 'Opening text for the fictional debate.',
  aff = affirmative, neg = negative, referee = umpire, ends = endsAt) => ({ tid, subject, message, affirmative: aff, negative: neg, umpire: referee, endsAt: ends });

export const debateDraft = { boardId: '7', subject: 'Fictional sky debate', message: 'A controlled opening for the debate replay.', affirmative,
  negative, endsAt, umpire };

export function createDebateForum() {
  const topics = new Map([42, 43, 44].map((tid) => [tid, topic(tid)]));
  const votes: { actor: string; threadId: number; selection: { stand: number } | { postId: string } }[] = [];
  let editorMode: 'structured' | 'native' | 'cost' = 'structured';
  let endDefault = '';
  let outcome: 'success' | 'refused' | 'moderation' | 'wrong-positions' | 'lost' = 'success';
  let joinMode: 'normal' | 'wrong-side' | 'native' = 'normal';
  let replyStand = 0;
  let voteCost = false;
  let nextId = 45;
  let hold: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  const receipt = (uid: string) => ({ ok: 1, uid: Number(uid), type: 'result', schema: 13, login: 0 });
  async function handleRoute({ request, url, response, actor, uid, record, answer }: ForumRoute) {
    if (url.pathname !== '/forum.php' || uid === '0') return false;
    const query = url.searchParams;
    const mod = query.get('mod');
    const action = query.get('action');
    if (mod === 'post' && action === 'reply') {
      record('debate-reply-route', { stand: query.get('stand') });
      answer({ ok: 0 }, 403);
      return true;
    }
    if (mod === 'post' && action === 'newthread' && query.get('fid') === '7') {
      if (request.method === 'GET' && query.get('special') === '5') {
        record('debate-editor', { boardId: '7' });
        if (editorMode === 'native') { answer('<html><form id="postform"></form></html>'); return true; }
        answer({ ok: 1, type: 'post', schema: 16, uid: Number(uid), action: 'newthread', fid: 7, tid: 0, pid: 0, first: 1,
          submit: { url: `${editor}&extra=&topicsubmit=yes`, method: 'POST', fields: {
            formhash: 'fictional-hash', posttime: '1700000000', wysiwyg: '1', topicsubmit: 'true', save: '', special: '5',
          } },
          subject: { value: '', shown: 1, min: 1, max: 80, unit: 'dstrlen' }, message: { value: '', min: 10, max: 10000, unit: 'bytes' },
          special: { current: 5, specialextra: '', sortid: 0 }, options: [],
          debate: { inputs: [field('affirmpoint', '', 'textarea'), field('negapoint', '', 'textarea'), field('endtime', endDefault), field('umpire', '')] },
          ...(editorMode === 'cost' && { cost: { amount: 4, currency: 'tsb' } }),
        });
        return true;
      }
      if (request.method !== 'POST' || query.get('topicsubmit') !== 'yes') return false;
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      record('publish-debate', { boardId: '7', special: body.get('special') });
      if (outcome === 'moderation') {
        answer({ ...receipt(uid), kind: 'message', alert: 'right', message_key: 'post_newthread_mod_succeed', message: 'Pending moderation', url: '' });
        return true;
      }
      const tid = nextId++;
      topics.set(tid, topic(tid, body.get('subject') ?? '', body.get('message') ?? '', body.get('affirmpoint') ?? '',
        outcome === 'wrong-positions' ? 'A different stored negative position.' : body.get('negapoint') ?? '',
        body.get('umpire') ?? '', body.get('endtime') ?? ''));
      answer({ ...receipt(uid), kind: 'redirect', url: view(tid) });
      return true;
    }
    const tid = Number(query.get('tid'));
    const thread = topics.get(tid);
    if (!thread) return false;
    if (mod === 'viewthread' && request.method === 'GET') {
      record('read-debate', { threadId: String(tid), page: query.get('page') ?? '1' });
      if (joinMode === 'native') { answer('<html>Native thread</html>'); return true; }
      const stand = (side: number) => votes.filter(({ threadId, selection }) => threadId === tid && 'stand' in selection && selection.stand === side).length;
      const voteBase = `/forum.php?mod=misc&action=debatevote&tid=${tid}`;
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(uid),
        thread: { tid, fid: 7, special: 5, draft: 0, displayorder: 0, subject: thread.subject, closed: 0, authorid: 101 },
        reply: { stand: replyStand },
        posts: [{ pid: tid * 10, first: 1, authorid: 101, message: thread.message, invisible: 0 },
          { pid: tid * 10 + 1, first: 0, stand: 1, authorid: 101, invisible: 0 },
          { pid: tid * 10 + 2, first: 0, stand: 2, authorid: 202, invisible: 0 }],
        special: { type: 'debate', ended: 0, endtime: 1800373500, umpire: thread.umpire, can_vote: 1, reply_stand: replyStand,
          voted: Number(votes.some(({ actor: voter, threadId }) => actor === voter && threadId === tid)),
          affirmpoint: thread.affirmative, negapoint: thread.negative, affirmvotes: stand(1), negavotes: stand(2),
          vote: { action_template: `${voteBase}&stand={stand}`, method: 'GET', fields: { inajax: '1' },
            ...(voteCost && { cost: { amount: 2, currency: 'tsb' } }) },
          vote_post: { action_template: `${voteBase}&pid={pid}`, method: 'GET', fields: { inajax: '1' } },
          join_template: `/forum.php?mod=post&action=reply&fid=7&tid=${tid}&stand=${joinMode === 'wrong-side' ? '1&side={stand}' : '{stand}'}`,
        },
      });
      return true;
    }
    if (mod === 'misc' && action === 'debatevote') {
      const postId = query.get('pid');
      const selection = postId ? { postId } : { stand: Number(query.get('stand')) };
      record('vote-debate', { threadId: String(tid), ...selection, ajax: request.headers['x-requested-with'] === 'XMLHttpRequest' });
      const gate = hold;
      hold = undefined;
      gate?.entered.resolve();
      if (gate) await gate.released.promise;
      const result = { ...receipt(uid), kind: 'handle', alert: 'right' };
      if (outcome === 'refused') { answer({ ...result, ok: 0, alert: 'error', message_key: 'debate_poll_myself' }); return true; }
      if (votes.some(({ actor: voter, threadId }) => actor === voter && threadId === tid)) {
        answer({ ...result, message_key: 'debate_poll_voted', alert: 'info' }); return true;
      }
      if (request.method !== 'GET' || query.get('inajax') !== '1' || request.headers['x-requested-with'] !== 'XMLHttpRequest') {
        answer({ ...result, ok: 0, alert: 'error' }); return true;
      }
      votes.push({ actor, threadId: tid, selection });
      if (outcome === 'lost') response.destroy();
      else answer({ ...result, message_key: 'debate_poll_succeed', message: 'Voted' });
      return true;
    }
    return false;
  }
  return { handleRoute, setEditorMode(mode: typeof editorMode) { editorMode = mode; }, setEndDefault(value: string) { endDefault = value; },
    setOutcome(value: typeof outcome) { outcome = value; }, setJoinMode(value: typeof joinMode) { joinMode = value; },
    setReplyStand(value: number) { replyStand = value; }, setVoteCost(value: boolean) { voteCost = value; },
    setNegative(tid: number, value: string) { const thread = topics.get(tid); if (thread) thread.negative = value; },
    holdNextVote() {
      const gate = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      hold = gate;
      return { entered: gate.entered.promise, release: () => gate.released.resolve() };
    },
    snapshot: () => ({ topics: [...topics.values()].map(({ tid, affirmative, negative, umpire, endsAt }) =>
      ({ tid, affirmative, negative, umpire, endsAt })), votes: structuredClone(votes) }),
  };
}
