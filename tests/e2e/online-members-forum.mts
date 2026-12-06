import type { ForumRoute } from './forum.mts';

const birch = { uid: 204, username: 'Fictional Birch', groupid: 10, grouptitle: 'Member', lastactivity: 1794534100, invisible: 0 };
const elm = { uid: 206, username: 'Fictional Elm' };
const invisible = { uid: 205, username: 'Fictional Ash', invisible: 1 };
export type OnlineScenario = 'normal' | 'wrong-verified-viewer' | 'wrong-capability-viewer' | 'wrong-list-viewer' |
  'guest-list-viewer' | 'wrong-page' | 'wrong-scope' | 'unavailable' | 'ordinary-counts' | 'unauthorized-invisible' |
  'unestablished-invisible' | 'privileged-empty' | 'unrequested-member';

export function createOnlineMembersForum() {
  let scenario: OnlineScenario = 'normal';
  let statusReads = 0;
  function isRead({ request, url }: ForumRoute, action: string) {
    return request.method === 'GET' && url.pathname === '/plugin.php' && url.searchParams.get('id') === 'tsdmapp:api' &&
      url.searchParams.get('action') === action;
  }
  function beforeRoute(route: ForumRoute) {
    if (!isRead(route, 'status') || route.actor === 'guest') return false;
    statusReads++;
    const capability = statusReads === 2;
    const mismatch = capability ? scenario === 'wrong-capability-viewer' : scenario === 'wrong-verified-viewer';
    const viewer = mismatch ? '202' : route.uid;
    route.record(capability ? 'online-capability' : 'status', { viewer });
    route.answer({ ok: 1, uid: viewer, version: '4.2.0', api: 79, actions: ['status', 'online'], online: capability && scenario === 'unavailable' ? 0 : 1 });
    return true;
  }
  function handleRoute(route: ForumRoute) {
    if (!isRead(route, 'online')) return false;
    const query = route.url.searchParams;
    const scope = query.get('scope');
    const page = Number(query.get('page') ?? 1);
    const viewer = scenario === 'wrong-list-viewer' ? '202' : scenario === 'guest-list-viewer' ? '0' : route.uid;
    route.record('online-list', { scope, pageSent: query.get('page'), uidsSent: query.get('uids'), viewer });
    const envelope = { ok: 1, uid: viewer, type: 'online', schema: 79, scope: scenario === 'wrong-scope' ? 'friends' : scope };
    if (scope === 'friends') {
      route.answer({ ...envelope, see_invisible: 1, counts: { members: 8, guests: 3, invisible: 2 }, members: [invisible] });
    } else if (scope === 'uids') {
      const selected = query.get('uids')?.split(',') ?? [];
      const rows = selected.includes('204') ? [birch] : [];
      route.answer({ ...envelope, members: scenario === 'unrequested-member' ? [birch, elm] : rows });
    } else {
      const paging = { page: scenario === 'wrong-page' ? 1 : page, perpage: 1, total: 2, has_more: page === 1 ? 1 : 0 };
      const members = [page === 1 ? birch : elm];
      const ordinary = { see_invisible: 0, counts: { members: null, guests: 0, invisible: 9 } };
      const payload = { ...envelope, ...paging, members };
      switch (scenario) {
        case 'ordinary-counts': route.answer({ ...payload, ...ordinary }); break;
        case 'unauthorized-invisible': route.answer({ ...payload, ...ordinary, members: [invisible] }); break;
        case 'unestablished-invisible': route.answer({ ...payload, members: [invisible] }); break;
        case 'privileged-empty':
          route.answer({ ...payload, see_invisible: 1, counts: { members: 0, guests: 0, invisible: 0 }, total: 0, has_more: 0, members: [] });
          break;
        default: route.answer(payload);
      }
    }
    return true;
  }
  return { beforeRoute, handleRoute, reset(next: OnlineScenario = 'normal') { scenario = next; statusReads = 0; } };
}
