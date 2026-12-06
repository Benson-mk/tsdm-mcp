import type { ForumRoute } from './forum.mts';

const birch = { uid: 204, username: 'Fictional Birch', gid: 1 };
const elm = { uid: 205, username: 'Fictional Elm', gid: 0 };
const people = new Map([birch, elm, { uid: 206, username: 'Fictional Cedar', gid: 1 },
  { uid: 207, username: 'Fictional Aspen', gid: 0 }, { uid: 208, username: 'Fictional Oak', gid: 1 },
  { uid: 220, username: 'Fictional Maple', gid: 1 }, { uid: 221, username: 'Fictional Fir', gid: 1 },
  { uid: 222, username: 'Fictional Beech', gid: 1 }]
  .map((person) => [String(person.uid), person]));
const groups = [{ id: 0, name: 'Other' }, { id: 1, name: 'Study' }];
const approvalLink = (id: string) => `/home.php?mod=spacecp&ac=friend&op=add&uid=${id}&from=notice`;

export function createContactsFixture() {
  const effects: unknown[] = [];
  const sent = new Set<string>();
  const approved = new Set<string>();
  let creditsDebited = 0;
  let hideRequest = false;
  let approvalRoute: string | undefined;
  let droppedApproval = false;
  let cost = 2;
  let studyLabel = 'Study';
  let hold: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  async function handleRoute({ request, response, url, answer, record, uid, actor }: ForumRoute) {
    const q = url.searchParams;
    if (q.get('do') === 'friend' && q.get('mod') === 'space') {
      const page = Number(q.get('page') ?? 1);
      const group = Number(q.get('group') ?? -1);
      const friends = (page === 2 ? [elm] : [birch, ...['207', '208'].flatMap((id) => {
        const person = people.get(id);
        return person && approved.has(`${uid}:${id}`) ? [person] : [];
      })]).filter(({ gid }) => group === -1 || group === gid);
      record('friends', { page, group });
      answer({ ok: 1, uid: Number(uid), type: 'friend', schema: 10, self: 1, owner: { uid }, view: 'me', kind: '',
        page, group, pages: group === -1 ? 2 : 1, has_next: Number(page === 1 && group === -1), count: group === -1 ? 2 : friends.length,
        groups, friends });
      return true;
    }
    if (q.get('mod') === 'space' && q.has('uid')) {
      const person = people.get(q.get('uid') ?? '');
      record('member', { memberId: q.get('uid') });
      answer(person ? { ok: 1, uid: Number(uid), type: 'profile', schema: 4, user: person } : { ok: 0, error: 'message', message: 'Member not found' });
      return true;
    }
    if (q.get('id') === 'atplus:search' && request.method === 'POST') {
      const form = new URLSearchParams((await Array.fromAsync(request)).join(''));
      if (form.get('op') === 'init') {
        record('mention-suggestions');
        answer({ ok: 1, uid, recent: [elm], friends: [birch] });
      } else {
        record('mention-search', { query: form.get('q') });
        answer({ ok: 1, uid, list: [birch, { uid: 209, username: 'Fictional Birchwood' }] });
      }
      return true;
    }
    if (q.get('action') === 'notify' && request.method === 'GET') {
      const notice = (id: number, peer: string) => ({ id, type: 'friend', new: 1, authorid: peer, dateline: 1796500000,
        note: `<a href="${(id === 601 && approvalRoute ? approvalRoute : approvalLink(peer)).replaceAll('&', '&amp;')}">Approve</a>` });
      const notices = [
        ...(uid === '101' && droppedApproval && !approved.has('101:208') ? [notice(603, '208')] : []),
        ...(uid === '101' && !hideRequest && !approved.has('101:207') ? [notice(601, '207')] : []),
        ...(uid === '202' ? [notice(602, '207')] : []),
      ];
      record('incoming-requests', { noticeIds: notices.map(({ id }) => id) });
      answer({ ok: 1, uid, has_more: 0, counts: { notice: notices.length }, time: 1796500000, notices });
      return true;
    }
    if (q.get('mod') !== 'spacecp' || q.get('ac') !== 'friend') return false;
    const memberId = q.get('uid') ?? '0';
    const key = `${uid}:${memberId}`;
    const show = (message_key: string, ok: number) => answer({ ok, uid, type: 'result', schema: 13, kind: 'handle', message_key,
      values: { uid: memberId }, login: 0 });
    if (request.method === 'GET') {
      if (['addsubmit', 'add2submit', 'formhash'].some((field) => q.has(field))) {
        record('unsafe-friend-get', { memberId });
        answer({ ok: 0 }, 400);
        return true;
      }
      const approve = q.get('from') === 'notice';
      record('friend-dialog', { memberId, approve });
      if (memberId === '221') {
        answer('<form>Fictional native dialog</form>');
      } else if (approved.has(key)) {
        answer({ ok: 0, uid, message_key: 'friends_add', message: '已經是好友' });
      } else if (sent.has(key)) {
        show('waiting_for_the_other_test', 0);
      } else {
        answer({ ok: 1, uid, type: 'form', schema: 17, form: 'friendadd', mode: approve ? 'approve' : 'add', touid: memberId,
          submit: { url: `/home.php?mod=spacecp&ac=friend&op=add&uid=${memberId}`, method: memberId === '222' ? 'GET' : 'POST', enctype: 'application/x-www-form-urlencoded',
            fields: { formhash: 'fictional_token', handlekey: approve ? `afr_${memberId}` : `addfriendhk_${memberId}`,
              ...(approve ? { from: 'notice', add2submit: 'true' } : { addsubmit: 'true' }) } },
          gid: { name: 'gid', value: '1', choices: groups.map(({ id, name }) => ({ value: String(id), label: id === 1 ? studyLabel : name })) },
          note: approve ? null : { name: 'note', max: 30 }, hook_fields: [], unsupported: [],
          ...(approve ? {} : { cost: { amount: cost, currency: 'tsb' } }) });
      }
      return true;
    }
    const form = new URLSearchParams((await Array.fromAsync(request)).join(''));
    const mode = form.get('add2submit') ? 'approve' : 'send';
    const effect = { actor, memberId, mode, groupId: form.get('gid'), note: form.get('note'), method: request.method };
    effects.push(effect);
    record('friend-effect', { memberId, mode });
    const gate = hold;
    hold = undefined;
    gate?.entered.resolve();
    await gate?.released.promise;
    if (memberId === '220') {
      show('fictional_refusal', 0);
    } else if (mode === 'approve') {
      approved.add(key);
      if (memberId === '208') request.socket.destroy();
      else show('friends_add', 1);
    } else {
      creditsDebited += cost;
      sent.add(key);
      show('request_has_been_sent', 1);
    }
    return true;
  }
  return { options: { handleRoute, statusFields: { forms: ['friendadd'] } }, effects,
    snapshot: () => ({ sent: [...sent], approved: [...approved], creditsDebited }),
    setCost(value: number) { cost = value; }, setStudyLabel(value: string) { studyLabel = value; }, hideRequest(value: boolean) { hideRequest = value; },
    addDroppedApproval() { droppedApproval = true; }, setApprovalRoute(value?: string) { approvalRoute = value; },
    holdEffect() {
      const gate = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      hold = gate;
      return { entered: gate.entered.promise, release: () => gate.released.resolve() };
    },
  };
}
