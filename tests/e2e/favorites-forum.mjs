import { randomBytes } from 'node:crypto';
import { createDiscoveryFixture } from './discovery-forum.mjs';

export const initialFavorites = {
  A: { forum: [], thread: [{ recordId: '4001', targetId: '40' }] },
  B: { forum: [], thread: [{ recordId: '5202', targetId: '42' }] },
};
const targets = {
  forum: { 7: { title: 'Night sky', recordId: '701' } },
  thread: {
    40: { title: 'Cloud cover', recordId: '4001' },
    42: { title: 'Fictional stargazing', recordId: '4201' },
    43: { title: 'Meridian notes', recordId: '4301' },
  },
};

export function createFavoritesFixture() {
  const discovery = createDiscoveryFixture();
  const favorites = structuredClone(initialFavorites);
  const formTokens = new Map();
  let dropSave = false;
  let limitPage = false;

  return {
    snapshot: () => structuredClone(favorites),
    dropNextSaveResponse() { dropSave = true; },
    limitNextThreadContinuation() { limitPage = true; },
    async handleRoute(context) {
      const { request, response, actor, uid, session, url, record, answer } = context;
      if (!favorites[actor] || url.pathname !== '/home.php') return discovery.handleRoute(context);
      const query = url.searchParams;
      const kind = query.get('type');
      if (kind !== 'forum' && kind !== 'thread') return false;
      const rows = favorites[actor][kind];
      if (request.method === 'GET' && query.get('mod') === 'space' && query.get('do') === 'favorite') {
        const page = Number(query.get('page') ?? '1');
        if (limitPage && kind === 'thread' && page > 1) {
          limitPage = false;
          record('favorites-limited', { kind, page });
          answer({}, 429);
          return true;
        }
        const pageRows = rows.slice(page - 1, page);
        record('favorites-page', { kind, page, targetIds: pageRows.map(({ targetId }) => targetId) });
        answer({ ok: 1, uid: Number(uid), type: 'favorite', schema: 8, kind, page,
          pages: Math.max(1, rows.length), has_next: Number(page < rows.length), count: rows.length,
          items: pageRows.map(({ recordId, targetId }) => ({
            favid: recordId, id: targetId, idtype: kind === 'forum' ? 'fid' : 'tid', kind,
            title: targets[kind][targetId].title,
          })) });
        return true;
      }
      const targetId = query.get('id');
      if (query.get('mod') !== 'spacecp' || query.get('ac') !== 'favorite' ||
          query.has('op') || !Object.hasOwn(targets[kind], targetId ?? '')) return false;
      const existing = rows.some((row) => row.targetId === targetId);
      const handlekey = kind === 'forum' ? 'favoriteforum' : 'k_favorite';
      const formKey = `${session}/${kind}/${targetId}`;
      const ajax = request.headers['x-requested-with'] === 'XMLHttpRequest';
      if (request.method === 'GET') {
        record('favorite-form', { kind, targetId, existing });
        if (!ajax || query.get('tsdmform') !== '1') {
          answer({ ok: 0, uid: Number(uid) }, 403);
        } else if (existing) {
          answer({ ok: 0, uid: Number(uid), form: 'favorite', error: 'message', message_key: 'favorite_repeat' });
        } else {
          const formhash = randomBytes(12).toString('hex');
          formTokens.set(formKey, formhash);
          answer({ ok: 1, uid: Number(uid), type: 'form', schema: 17, form: 'favorite', favtype: kind,
            id: targetId, hook_fields: [], unsupported: [], submit: {
              method: 'POST', enctype: 'application/x-www-form-urlencoded',
              url: `/home.php?mod=spacecp&ac=favorite&type=${kind}&id=${targetId}&spaceuid=0`,
              fields: { formhash, handlekey, favoritesubmit: 'true' },
            } });
        }
        return true;
      }
      if (request.method !== 'POST') return false;
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const formhash = formTokens.get(formKey);
      formTokens.delete(formKey);
      if (existing || !ajax || !formhash || formhash !== fields.get('formhash') ||
          fields.get('handlekey') !== handlekey || fields.get('favoritesubmit') !== 'true') {
        record('favorite-save', { kind, targetId, effect: 'refused' });
        answer({ ok: 0, uid: Number(uid) }, 403);
        return true;
      }
      const { recordId } = targets[kind][targetId];
      rows.push({ recordId, targetId });
      record('favorite-save', { kind, targetId, effect: dropSave ? 'stored-response-dropped' : 'stored' });
      if (dropSave) {
        dropSave = false;
        response.destroy();
      } else {
        answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'handle',
          message_key: 'favorite_do_success', values: { favid: recordId, id: targetId } });
      }
      return true;
    },
  };
}
