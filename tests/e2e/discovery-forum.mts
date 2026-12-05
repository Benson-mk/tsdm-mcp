import type { ForumRoute } from './forum.mts';

type DiscussionId = '40' | '42' | '99';

export const discoveryState = {
  board: { id: '7', pages: [['40'], ['42']] satisfies [DiscussionId[], DiscussionId[]] },
  thread: { id: '42', pages: [['101'], ['202', '203']] },
  restrictedThread: { id: '99', readers: ['B'] },
  search: { id: '8', owner: 'A', keyword: 'fixture skies', pages: [['40'], ['42']] satisfies [DiscussionId[], DiscussionId[]] },
  targetPost: { id: '203', text: 'The telescope was beside the north gate.' },
};

const discussion = {
  40: { tid: 40, fid: 7, subject: 'Cloud cover' },
  42: { tid: 42, fid: 7, subject: 'Fictional stargazing' },
  99: { tid: 99, fid: 7, subject: 'Restricted observing group' },
};

function findDiscussion(id: string | null) {
  return id === '40' || id === '42' || id === '99' ? discussion[id] : undefined;
}

export function createDiscoveryFixture() {
  let targetText = discoveryState.targetPost.text;
  let pausePage: (() => void) | undefined;
  let rejectNextPermalink = false;

  return {
    pauseNextThreadPage() {
      return new Promise<void>((resolve) => { pausePage = resolve; });
    },
    changeTargetText(text: string) { targetText = text; },
    rejectNextPermalink() { rejectNextPermalink = true; },
    handleRoute({ request, response, url, actor, uid: memberUid, record, answer }: ForumRoute) {
      if (request.method !== 'GET' || actor === 'guest') return false;
      const query = url.searchParams;
      const uid = Number(memberUid);
      const mod = query.get('mod');
      const page = Number(query.get('page') ?? 1);
      const send = (body: Record<string, unknown>) => { answer({ ok: 1, uid, ...body }); return true; };
      const redirect = (location: string) => { response.writeHead(302, { Location: location }); response.end(); return true; };

      if (url.pathname === '/search.php' && mod === 'forum' && query.get('searchsubmit') === 'yes') {
        if (query.get('srchtxt') === discoveryState.search.keyword && !query.has('searchid')) {
          record('search-submit', { searchId: '8' });
          return redirect('/search.php?mod=forum&searchid=8&orderby=lastpost&ascdesc=desc&searchsubmit=yes');
        }
        if (query.get('searchid') === '8' && !query.has('srchtxt')) {
          record('search-page', { searchId: '8', page });
          if (actor !== discoveryState.search.owner || (page !== 1 && page !== 2)) {
            answer({ ok: 0, uid, message: '搜索结果已过期' });
            return true;
          }
          return send({ type: 'search', schema: 6, searchid: 8, keyword: discoveryState.search.keyword,
            orderby: 'lastpost', ascdesc: 'desc', count: 2, page, pages: 2, has_next: Number(page === 1),
            threads: discoveryState.search.pages[page - 1].map((id) => discussion[id]) });
        }
      }
      if (url.pathname !== '/forum.php') return false;
      if (mod === 'forumdisplay' && query.get('fid') === '7' && (page === 1 || page === 2)) {
        record('board-page', { boardId: '7', page });
        return send({ type: 'forum', schema: 2, forum: { fid: 7, name: 'Night sky' }, page, pages: 2,
          threads: discoveryState.board.pages[page - 1].map((id) => discussion[id]) });
      }
      if (mod === 'redirect' && query.get('goto') === 'findpost' &&
          query.get('ptid') === '42' && query.get('pid') === '203') {
        const wrongThread = rejectNextPermalink;
        rejectNextPermalink = false;
        record('find-post', { threadId: '42', postId: '203', redirectThreadId: wrongThread ? '99' : '42' });
        return redirect(`/forum.php?mod=viewthread&tid=${wrongThread ? '99' : '42'}&page=2#pid203`);
      }
      const work = findDiscussion(query.get('tid'));
      if (mod !== 'viewthread' || !work || work.tid === 40) return false;
      const threadId = String(work.tid);
      if (threadId === '99' && actor === 'A') {
        record('thread-denied', { threadId });
        answer('<div id="messagetext">抱歉，您没有权限访问该版块</div>');
        return true;
      }
      const pages = threadId === '42' ? 2 : 1;
      const servedPage = Math.min(page, pages);
      if (threadId === '42' && page === 2 && pausePage) {
        record('thread-page-held', { threadId, requestedPage: page });
        const dispatchObserved = pausePage;
        pausePage = undefined;
        dispatchObserved();
        return true;
      }
      record('thread-page', { threadId, requestedPage: page, servedPage });
      const post = (pid: number, position: number, message: string) => ({ pid, position, authorid: 222, message });
      const posts = threadId === '99' ? [post(9901, 1, 'Observer access confirmed.')]
        : servedPage === 1 ? [post(101, 1, 'Opening discussion.')]
        : [post(202, 2, 'The south gate was closed.'), post(203, 3, targetText)];
      return send({ type: 'thread', schema: 15, thread: work, forum: { fid: 7, name: 'Night sky' },
        page: servedPage, pages, posts });
    },
  };
}
