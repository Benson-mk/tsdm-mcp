import { randomUUID } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

export const activityDraft = {
  account: 'A', boardId: '7', subject: 'Fictional cloud workshop', message: 'Bring a notebook to the fictional workshop.',
  settings: { startsAt: '2099-05-16 15:30', endsAt: '2099-05-16 17:30', place: 'Fictional room', city: 'Fictional city',
    category: 'Workshop', capacity: 8, gender: '0', cost: 15, credit: 3, expiresAt: '2099-05-15 17:30',
    requiredProfileFields: ['mobile'], extraFields: ['Accessibility question'] },
};
const editor = '/forum.php?mod=post&action=newthread&fid=7';
const thread = '/forum.php?mod=viewthread&tid=42';
const field = (name: string, value = '', type = 'text', extra: object = {}) => ({ name, value, type, ...extra });
type Effect = { operation: 'publish' | 'apply' | 'cancel'; actor: string; method: string | undefined; mode: string };
type Mode = 'normal' | 'moderation' | 'refused' | 'drop';

export function createActivityFixture() {
  const formHash = randomUUID();
  const prefills = { biography: randomUUID(), note: randomUUID() };
  const applicationAnswer = randomUUID();
  const cancellationAnswer = randomUUID();
  const applications = new Set<string>();
  const checkedAnswers: boolean[] = [];
  let formMode: 'normal' | 'file' | 'readonly' | 'wrong-post' | 'get' | 'wrong-viewer' = 'normal';
  let profileFieldReadOnly = false;
  let participationCost: number | undefined;
  let participationCredit: number | undefined;
  let participationFee: number | undefined;
  let questionTitle = 'Session size';
  const effects: Effect[] = [];
  let editorCredit = '2';
  let editorFee: number | undefined;
  let mode: Mode = 'normal';
  let stored: { uid: string; subject: string; message: string; settings: typeof activityDraft.settings } | undefined;
  let gate: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;

  function recordEffect(route: ForumRoute, operation: Effect['operation']) {
    effects.push({ operation, actor: route.actor, method: route.request.method, mode });
    route.record(`activity-${operation}`, { mode });
    const pending = gate;
    gate = undefined;
    pending?.entered.resolve();
    return pending?.released.promise;
  }
  function receipt(route: ForumRoute, outcome: string, ok = 1, echoedAnswer?: string | null) {
    route.answer({ ok, uid: Number(route.uid), type: 'result', schema: 13, kind: 'message', login: 0, message_key: outcome,
      ...(echoedAnswer && { message: echoedAnswer }) });
  }
  async function handleRoute(route: ForumRoute) {
    const { request, url, answer, record, uid } = route;
    const q = url.searchParams;
    if (url.pathname !== '/forum.php') return false;
    if (q.get('mod') === 'post' && q.get('action') === 'newthread' && q.get('fid') === '7') {
      if (request.method === 'GET') {
        if (q.has('topicsubmit') || q.get('special') !== '4') return false;
        record('activity-editor', { editorCredit, feeOffered: editorFee !== undefined });
        answer({ ok: 1, type: 'post', schema: 16, uid: Number(uid), action: 'newthread', fid: 7, tid: 0, pid: 0, first: 1,
          submit: { url: `${editor}&extra=&topicsubmit=yes`, method: 'POST',
            fields: { formhash: formHash, posttime: '1700000000', wysiwyg: '1', topicsubmit: 'true', save: '', special: '4' } },
          subject: { value: '', shown: 1, min: 1, max: 80, unit: 'dstrlen' }, message: { value: '', min: 10, max: 10000, unit: 'bytes' },
          special: { current: 4, specialextra: '', sortid: 0 }, price: { input: field('price', '0') },
          ...(editorFee !== undefined && { fee: { amount: editorFee, currency: 'tsb' } }),
          activity: { extnum: 2, inputs: [field('starttimefrom[0]'), field('starttimefrom[1]'), field('starttimeto'),
            field('activitytime', '1', 'checkbox', { checked: 0 }), field('activityplace'), field('activitycity'), field('activityclass'),
            field('activitynumber', '5'), field('gender', '0', 'select', { choices: [{ value: '0', label: 'Any' }, { value: '1', label: 'Offered' }] }),
            field('userfield[]', 'mobile', 'checkbox', { checked: 0, readonly: Number(profileFieldReadOnly) }), field('activitycredit', editorCredit), field('cost', '0'),
            field('activityexpiration'), field('activityaid', '', 'hidden'), field('activityaid_url', '', 'hidden'), field('extfield', '', 'textarea')] } });
        return true;
      }
      if (request.method !== 'POST' || q.get('topicsubmit') !== 'yes') return false;
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      await recordEffect(route, 'publish');
      if (mode === 'refused' || body.get('formhash') !== formHash) {
        receipt(route, 'post_subject_toolong', 0);
        return true;
      }
      if (mode === 'moderation') {
        receipt(route, 'post_newthread_mod_succeed');
        return true;
      }
      stored = { uid, subject: body.get('subject') ?? '', message: body.get('message') ?? '', settings: {
        startsAt: body.get('starttimefrom[1]') || body.get('starttimefrom[0]') || '', endsAt: body.get('starttimeto') ?? '',
        place: body.get('activityplace') ?? '', city: body.get('activitycity') ?? '', category: body.get('activityclass') ?? '',
        capacity: Number(body.get('activitynumber')), gender: body.get('gender') ?? '', cost: Number(body.get('cost')),
        credit: Number(body.get('activitycredit')), expiresAt: body.get('activityexpiration') ?? '',
        requiredProfileFields: [...body].filter(([key]) => key.startsWith('userfield[')).map(([, value]) => value),
        extraFields: (body.get('extfield') ?? '').split('\n'),
      } };
      if (mode === 'drop') request.socket.destroy();
      else answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'redirect', login: 0, url: new URL(thread, url).href });
      return true;
    }
    if (q.get('mod') === 'misc' && q.get('action') === 'activityapplies' && q.get('fid') === '7' &&
        q.get('tid') === '42' && q.get('pid') === '101' && stored) {
      if (request.method !== 'POST') {
        record('unexpected-effect-get');
        answer({ ok: 0 }, 400);
        return true;
      }
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const cancel = body.get('activitycancel') === 'true';
      await recordEffect(route, cancel ? 'cancel' : 'apply');
      const matches = body.get('formhash') === formHash && (cancel ?
        body.get('message') === cancellationAnswer && applications.has(uid) :
        body.get('handlekey') === 'activityapplies' && body.get('activitysubmit') === 'true' && q.get('inajax') === '1' &&
        body.get('payment') === '0' && body.get('field-size') === 'large' && body.get('message') === applicationAnswer &&
        body.get('date-choice[0]') === 'day' && body.get('biography') === '' && !applications.has(uid));
      checkedAnswers.push(matches);
      if (mode === 'refused' || !matches) {
        receipt(route, 'activity_refused', 0, body.get('message'));
        return true;
      }
      if (cancel) applications.delete(uid);
      else applications.add(uid);
      if (mode === 'drop') request.socket.destroy();
      else receipt(route, cancel ? 'activity_cancel_success' : 'activity_completion', 1, body.get('message'));
      return true;
    }
    if (q.get('mod') === 'viewthread' && q.get('tid') === '42' && request.method === 'GET' && stored) {
      const applied = applications.has(uid);
      record('activity-thread', { applied });
      const details = stored.settings;
      const action = `/forum.php?mod=misc&action=activityapplies&fid=7&tid=42&pid=${formMode === 'wrong-post' ? '102' : '101'}`;
      const method = formMode === 'get' ? 'GET' : 'POST';
      const applyFields = [
        field('payment', '0', 'radio', { title: 'Payment choice', required: 1, choices: [{ value: '0', label: 'Own expenses' }] }),
        field('field-size', 'small', 'select', { title: questionTitle, required: 1,
          choices: [{ value: 'small', label: 'Small' }, { value: 'large', label: 'Large' }] }),
        field('message', prefills.note, 'textarea', { title: 'Private application note', required: 1 }),
        field('date-choice', '', 'checkbox', { choices: [{ value: 'day', label: 'Day' }] }),
        field('biography', prefills.biography, 'text', { readonly: Number(formMode === 'readonly') }),
      ];
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(formMode === 'wrong-viewer' ? '101' : uid), formhash: formHash,
        thread: { tid: 42, fid: 7, special: 4, draft: 0, displayorder: 0, subject: stored.subject, closed: 0, authorid: Number(stored.uid) },
        posts: [{ pid: 101, first: 1, authorid: Number(stored.uid), message: stored.message, invisible: 0 }],
        special: { type: 'activity', class: details.category, place: details.place, city: details.city, number: details.capacity,
          starttimefrom: details.startsAt, starttimeto: details.endsAt, expiration: details.expiresAt, gender: details.gender,
          cost: participationCost ?? details.cost, credit: participationCredit ?? details.credit, userfield: details.requiredProfileFields, extfield: details.extraFields,
          applied: Number(applied), can_apply: Number(!applied), can_cancel: Number(applied),
          ...(participationFee !== undefined && { fee: { amount: participationFee, currency: 'tsb' } }),
          ...(applied ? { cancel: { action, method, fields: { activitycancel: 'true' }, inputs: [field('message', prefills.note, 'text')] } } :
            { apply: { action, method, fields: { handlekey: 'activityapplies', activitysubmit: 'true' },
              inputs: formMode === 'file' ? [field('attachment', '', 'file', { required: 1 })] : applyFields } }),
        } });
      return true;
    }
    return false;
  }
  return { handleRoute, effects, snapshot: () => stored, formHash, prefills, applicationAnswer, cancellationAnswer, checkedAnswers,
    applications: () => [...applications], setFormMode(value: typeof formMode) { formMode = value; },
    setParticipationCost(value?: number) { participationCost = value; },
    setParticipationCredit(value?: number) { participationCredit = value; }, setParticipationFee(value?: number) { participationFee = value; },
    setQuestionTitle(value: string) { questionTitle = value; },
    setEditorCredit(value: string) { editorCredit = value; }, setProfileFieldReadOnly(value: boolean) { profileFieldReadOnly = value; }, setEditorFee(value?: number) { editorFee = value; },
    setMode(value: Mode) { mode = value; },
    holdEffect() {
      const current = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      gate = current;
      return { entered: current.entered.promise, release: () => current.released.resolve() };
    },
  };
}
