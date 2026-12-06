import type { ForumRoute } from './forum.mts';

const field = (name: string, value = '', type = 'text', checks: Record<string, number> = {}) => ({ name, value, type, ...checks });
const subject = 'Fictional color poll';
const message = 'Choose a color for the fictional project.';
const initialLabels = ['Amber', 'Violet'];
const source = '/forum.php?mod=post&action=newthread&fid=7';
const createdURL = '/forum.php?mod=viewthread&tid=42';
type Stored = { uid: string; subject: string; message: string; choices: string[]; maxChoices: number;
  expiresAfterDays: number; resultsAfterVote: boolean; publicVotes: boolean };

export function createPollFixture() {
  const effects: { operation: string; actor: string; method: string | undefined }[] = [];
  let stored: Stored | undefined;
  const votes = new Map<string, string[]>();
  let voteLabel: string | undefined;
  let dropVote = false;
  let voterVisibility = true;
  let editorCost: number | undefined;
  let voteCost: number | undefined;
  let serveMax = 20;
  let nextMode: 'created' | 'moderation' | 'refused' | 'browser' = 'created';
  let hold: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  async function handleRoute({ request, url, response, record, answer, actor, uid }: ForumRoute) {
    const q = url.searchParams;
    if (url.pathname !== '/forum.php') return false;
    if (q.get('mod') === 'post' && q.get('action') === 'newthread' && q.get('fid') === '7') {
      if (request.method === 'GET') {
        if (q.has('topicsubmit') || q.has('formhash')) {
          record('unexpected-effect-get');
          answer({ ok: 0 }, 400);
          return true;
        }
        record('poll-editor', { maximumOptions: serveMax });
        if (nextMode === 'browser') {
          answer('<form>Fictional native editor</form>');
          return true;
        }
        answer({ ok: 1, type: 'post', schema: 16, uid: Number(uid), action: 'newthread', fid: 7, tid: 0, pid: 0, first: 1,
          submit: { url: `${source}&extra=&topicsubmit=yes`, method: 'POST',
            fields: { formhash: 'fictional-formhash', posttime: '1700000000', wysiwyg: '1', topicsubmit: 'true', save: '', special: '1' } },
          subject: { value: '', shown: 1, min: 1, max: 80, unit: 'dstrlen' },
          message: { value: '', min: 10, max: 10000, unit: 'bytes' },
          special: { current: 1, specialextra: '', sortid: 0 }, price: { input: field('price', '0') }, options: [field('usesig', '1', 'checkbox', { checked: 1 })],
          poll: { image: 0, max_options: serveMax, ...(editorCost !== undefined && { cost: { amount: editorCost, currency: 'tsb' } }), inputs: [field('polls', 'yes', 'hidden'), field('fid', '7', 'hidden'),
            field('tpolloption', '1', 'hidden'), field('polloptions', '', 'textarea'), field('maxchoices', '1'), field('expiration'),
            field('visibilitypoll', '1', 'checkbox', { checked: 0 }), field('overt', '1', 'checkbox', { checked: 0 })] } });
        return true;
      }
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      effects.push({ operation: 'publish', actor, method: request.method });
      const mode = nextMode;
      record('poll-publish', { mode });
      const gate = hold;
      hold = undefined;
      gate?.entered.resolve();
      await gate?.released.promise;
      if (mode === 'refused' || mode === 'moderation') {
        answer({ ok: mode === 'moderation' ? 1 : 0, uid: Number(uid), type: 'result', schema: 13, kind: 'message', login: 0,
          message_key: mode === 'moderation' ? 'post_newthread_mod_succeed' : 'post_subject_toolong', message: 'Fictional response' });
        return true;
      }
      stored = { uid, subject: fields.get('subject') ?? '', message: fields.get('message') ?? '', choices: (fields.get('polloptions') ?? '').split('\n'),
        maxChoices: Number(fields.get('maxchoices')), expiresAfterDays: Number(fields.get('expiration')),
        resultsAfterVote: fields.has('visibilitypoll'), publicVotes: fields.has('overt') };
      answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'redirect', login: 0, url: new URL(createdURL, url).href });
      return true;
    }
    if (q.get('mod') === 'misc' && q.get('action') === 'votepoll' && q.get('tid') === '42' && stored) {
      if (request.method !== 'POST') {
        record('unexpected-effect-get');
        answer({ ok: 0 }, 400);
        return true;
      }
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const choices = [...fields].filter(([key]) => key.startsWith('pollanswers[')).map(([, value]) => value);
      effects.push({ operation: 'vote', actor, method: request.method });
      record('poll-vote', { choices, dropped: dropVote });
      if (votes.has(uid) || !choices.length || choices.some((id) => !['201', '202'].includes(id))) {
        answer({ ok: 0, uid: Number(uid), type: 'result', schema: 13, kind: 'message', login: 0, message_key: 'fictional_refusal' });
        return true;
      }
      votes.set(uid, choices);
      if (dropVote) request.socket.destroy();
      else answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'redirect', login: 0,
        url: new URL(createdURL, url).href, message_key: 'thread_poll_succeed' });
      return true;
    }
    if (q.get('mod') === 'misc' && q.get('action') === 'viewvote' && q.get('tid') === '42' && stored) {
      const optionId = Number(q.get('polloptionid') ?? 201);
      const rows = [...votes].filter(([, choices]) => choices.includes(String(optionId)))
        .map(([uid]) => ({ uid: Number(uid), username: uid === '101' ? 'Fictional Voter A' : 'Fictional Voter B' }));
      record('poll-voters', { optionId, overt: voterVisibility });
      answer({ ok: 1, uid: Number(uid), type: 'poll_voters', schema: 49, tid: 42, polloptionid: optionId, overt: Number(voterVisibility),
        page: 1, pages: 1, perpage: 10, count: rows.length, voters: rows,
        options: stored.choices.map((text, index) => ({ id: index + 201, text, selected: Number(index + 201 === optionId) })) });
      return true;
    }
    if (q.get('mod') === 'viewthread' && q.get('tid') === '42' && request.method === 'GET' && stored) {
      record('poll-thread');
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(uid), formhash: 'fictional-formhash',
        thread: { tid: 42, fid: 7, special: 1, draft: 0, displayorder: 0, subject: stored.subject, closed: 0, authorid: Number(stored.uid) },
        posts: [{ pid: 901, first: 1, authorid: Number(stored.uid), message: stored.message, invisible: 0 }],
        ...(voteCost !== undefined && { fee: { amount: voteCost, currency: 'tsb' } }),
        special: { type: 'poll', results_visible: Number(!stored.resultsAfterVote || votes.has(uid)),
          can_vote: Number(!votes.has(uid)), voted: Number(votes.has(uid)), maxchoices: stored.maxChoices, multiple: Number(stored.maxChoices > 1),
          choices: stored.choices.map((text, index) => ({ id: index + 201, text: index === 1 ? voteLabel ?? text : text,
            votes: [...votes.values()].filter((ids) => ids.includes(String(index + 201))).length })),
          form: { action: '/forum.php?mod=misc&action=votepoll&fid=7&tid=42&pollsubmit=yes&quickforward=yes',
            method: 'POST', choice: 'pollanswers[]', fields: {} } } });
      return true;
    }
    return false;
  }
  return { handleRoute, effects, snapshot: () => stored, setLimit(value: number) { serveMax = value; },
    setMode(value: typeof nextMode) { nextMode = value; }, voteState: () => Object.fromEntries(votes),
    setVoteLabel(value?: string) { voteLabel = value; }, setDropVote(value: boolean) { dropVote = value; },
    setVoterVisibility(value: boolean) { voterVisibility = value; },
    setEditorCost(value?: number) { editorCost = value; }, setVoteCost(value?: number) { voteCost = value; },
    holdEffect() {
      const gate = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      hold = gate;
      return { entered: gate.entered.promise, release: () => gate.released.resolve() };
    },
  };
}
export const pollDraft = { account: 'A', boardId: '7', subject, message, choices: initialLabels, maxChoices: 2,
  expiresAfterDays: 3, resultsAfterVote: true, publicVotes: true };
