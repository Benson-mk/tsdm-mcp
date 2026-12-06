import type { ForumRoute } from './forum.mts';

export const guideViews = ['index', 'hot', 'digest', 'new', 'newthread', 'sofa', 'my'] as const;
export const rankingViews = {
  member: ['credit', 'post', 'onlinetime'],
  thread: ['heats', 'replies', 'views', 'favtimes'],
};
export const statisticsOps = ['basic', 'forumstat', 'team', 'modworks', 'memberlist', 'trend'];
export const guidePath = (view: string) => `/forum.php?mod=guide&view=${view}`;
export const statisticsPath = (op: string) => `/misc.php?mod=stat&op=${op}`;
const rankThreadURL = '/forum.php?mod=viewthread&tid=42';
const tagURL = '/misc.php?mod=tag&id=4';
const chart = `${statisticsPath('trend')}&xml=1&type=all`;
const board = { fid: 7, name: 'Night sky', description: 'Fictional astronomy' };
const categories = [{ fid: 5, name: 'Astronomy', forums: [board] }, { fid: 6, name: 'Other', forums: [] }];
const topics = [{ tid: 42, subject: 'Finding Jupiter' }, { tid: 43, subject: 'Finding Saturn' }];
const activeTopic = `<table><tr><td class="icn">1</td><th><a href="${rankThreadURL}">${topics[0].subject}</a></th><td>12</td></tr></table>`;

export function createDiscoveryViewsFixture() {
  const state = () => ({ categories, topics });
  let fault: 'wrong-viewer' | 'wrong-query' | 'wrong-page' | 'bad-chart' | undefined;
  function handleRoute({ request, response, url, uid, record, answer }: ForumRoute) {
    if (request.method !== 'GET' || uid === '0') return false;
    const query = url.searchParams;
    const mod = query.get('mod');
    if (url.pathname === '/forum.php' && (mod === null || mod === 'index')) {
      record('homepage', { section: query.get('gid'), representation: query.get('tsdmapp') });
      answer({ ok: 1, type: 'index', schema: 5, uid: Number(uid), categories, favorite_forums: [7] });
      return true;
    }
    if (url.pathname === '/forum.php' && mod === 'guide') {
      const view = query.get('view');
      const boardId = query.get('fid');
      const filter = query.get('filter') ?? '';
      const searchKey = query.get('searchkey') ?? '';
      const requestedPage = Number(query.get('page') ?? '1');
      const kind = view === 'my' ? query.get('type') ?? 'thread' : '';
      record('guide', { view, boardId, filter, searchKey, page: requestedPage, kind, representation: query.get('tsdmapp') });
      if (searchKey === 'redirect') {
        response.writeHead(302, { Location: guidePath('hot') }).end();
        return true;
      }
      if (searchKey === 'restricted') {
        answer('<div id="messagetext">沒有權限</div>', 403);
        return true;
      }
      const issue = fault;
      fault = undefined;
      const page = issue === 'wrong-page' ? 1 : requestedPage;
      const pages = boardId ? 2 : 1;
      const rows = [{ ...topics[page - 1], fid: board.fid, forum: board.name, ...(kind === 'reply' && { pid: 501 }) }];
      answer({ ok: 1, type: 'guide', schema: 7, uid: issue === 'wrong-viewer' ? 202 : Number(uid),
        view: issue === 'wrong-query' ? 'hot' : view, kind, fid: boardId, filter, searchkey: searchKey,
        page, pages, has_next: page < pages ? 1 : 0, threads: view === 'index' ? [] : rows,
        modules: view === 'index' ? [{ view: 'hot', more: guidePath('hot'), title: 'Active topics', count: 1, empty: '', threads: rows }] : [],
      });
      return true;
    }
    if (url.pathname !== '/misc.php') return false;
    if (mod === 'tag') {
      const id = query.get('id');
      const type = query.get('type');
      const page = query.get('page') ?? '1';
      record('tags', { id, type, page });
      const pager = page === '1' ? `<div class="pg"><strong>1</strong><a class="nxt" href="${tagURL}&amp;type=thread&amp;page=2">2</a></div>` :
        '<div class="pg"><strong>2</strong></div>';
      const listing = type ? pager : `<a href="${tagURL}&amp;type=thread">More</a>`;
      const row = page === '2' ? activeTopic.replace('tid=42', 'tid=43').replace(topics[0].subject, topics[1].subject) : activeTopic;
      answer(id ? `<main id="ct"><h1>Astronomy</h1><div class="tl">${row}${listing}</div></main>` :
        `<div class="taglist"><a href="${tagURL}" title="Topics 12">Astronomy</a></div>`);
      return true;
    }
    if (mod === 'ranklist') {
      const type = query.get('type');
      record('rankings', { type, view: query.get('view') });
      answer(type === 'thread' ? `<div class="tl">${activeTopic}</div>` :
        '<div class="hasrank"><dl><dt><a href="/home.php?mod=space&amp;uid=303">Observer</a></dt><dd class="ranknum">1</dd><dd><p>Total: 12</p></dd></dl></div>');
      return true;
    }
    if (mod !== 'stat') return false;
    const op = query.get('op') ?? 'basic';
    const boardId = query.get('fid');
    const month = query.get('month');
    if (query.get('xml') === '1') {
      record('trend-chart', { op, type: query.get('type') });
      const values = fault === 'bad-chart' ? '' : '<value xid="1">12</value>';
      fault = undefined;
      response.writeHead(200, { 'Content-Type': 'text/xml' });
      response.end(`<chart><xaxis><value xid="1">1101</value></xaxis><graphs><graph gid="0" title="Posts">${values}</graph></graphs></chart>`);
      return true;
    }
    record('statistics', { op, boardId, month });
    const chartMarkup = op === 'trend' ? `<div id="statchart"></div><script>statchart('${chart}')</script>` :
      boardId ? '<div id="statchart"></div>' : '';
    answer(`<div id="ct"><div class="mn"><h1 class="mt">${boardId ? 'Night sky statistics' : 'Forum statistics'}</h1>${chartMarkup}
      <table class="dt"><tr><th>Date</th><th>Posts</th></tr><tr><td>2026-11-01</td><td>12</td></tr></table>
      <a href="${statisticsPath('trend')}">Activity trends</a></div></div>`);
    return true;
  }
  return { handleRoute, reset: state, state, setFault(next: typeof fault) { fault = next; } };
}
