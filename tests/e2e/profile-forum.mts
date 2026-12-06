import { randomInt } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

const member = { uid: 204, username: 'Fictional Birch' };
const similar = { uid: 205, username: 'Fictional Birchwood' };

export function createProfileForum() {
  const registrationIP = ['192', '0', '2', randomInt(1, 255)].join('.');
  const nativeRegistrationIP = ['2001', 'db8', '', randomInt(1, 65536).toString(16)].join(':');
  const lastVisitIP = ['198', '51', '100', randomInt(1, 255)].join('.');
  const privateMarker = `raw-profile-${crypto.randomUUID()}`;
  function handleRoute({ request, url, actor, uid, record, answer }: ForumRoute) {
    const query = url.searchParams;
    if (request.method !== 'GET' || url.pathname !== '/home.php' || query.get('mod') !== 'space') return false;
    const requested = query.get('uid') ?? query.get('username');
    const route = query.has('tsdmapp') ? 'structured' : 'native';
    record('member-read', { requested, route });
    if (actor === 'guest') {
      answer({ ok: 0, login: 1 }, 401);
      return true;
    }
    const viewer = Number(uid);
    if (requested === '999' || requested === 'Fictional Missing') {
      answer({ ok: 0, uid: viewer, message: 'Member not found' });
      return true;
    }
    if (requested === '206') {
      answer({ ok: 1, type: 'profile', schema: 4, uid: 202, user: { uid: 206, username: 'Fictional Cedar' },
        stats: { extcredits: [] }, profiles: [], medals: [], manage_forums: [], groups: {}, activity: { regip: registrationIP } });
      return true;
    }
    if (requested === '208') {
      answer({ ok: 0, uid: viewer }, 403);
      return true;
    }
    if (requested === '210' || requested === '211') {
      if (route === 'structured') answer({ ok: 1, type: 'profile', schema: 4, uid: viewer });
      else answer(`<div id="um"><strong><a href="home.php?mod=space&uid=${uid}">Viewer</a></strong></div>
<div class="u_profile"><h2 class="mbn">Fictional Maple<span class="xw0">(UID: ${requested})</span></h2>
<ul id="pbbs"><li><em>在线时间</em>10 小时</li><li><em>注册 IP</em>${requested === '210' ? nativeRegistrationIP : '保密'}</li>
<li><em>上次访问 IP</em>${lastVisitIP}</li></ul></div>`);
      return true;
    }
    const user = ['Fictional Bir', '205', '207'].includes(requested ?? '') ? similar :
      ['209', '212', '213', '214'].includes(requested ?? '') ? { ...member, uid: Number(requested) } : member;
    const regip = requested === '213' ? privateMarker : actor === 'A' ? registrationIP : '';
    const envelope = { ok: 1, type: 'profile', schema: 4, uid: requested === '212' ? undefined :
      requested === '214' ? 0 : viewer, user: { ...user, online: 0, customstatus: 'Cloud watcher' } };
    if (requested === '209') {
      answer(envelope);
      return true;
    }
    answer({ ...envelope, stats: { friends: 3, credits: 79, extcredits: [{ id: 2, title: '天使币', unit: '枚', value: 5 }] },
      profiles: [{ id: 'bio', title: 'About', value: 'Observes clouds' },
        ...(regip ? [{ id: 'regip', title: '注册 IP', value: regip }] : [])],
      medals: [{ id: 90, name: 'Helper', description: 'Thanks' }], manage_forums: [],
      groups: { member: { gid: 7, title: 'Member' } }, activity: { oltime: 10, regdate: 1700000000, regip, lastip: lastVisitIP },
      unread: { notice: 42, pm: 1 }, internal: privateMarker });
    return true;
  }
  return { handleRoute, registrationIP, nativeRegistrationIP, lastVisitIP, privateMarker };
}
