import type { ForumRoute } from './forum.mts';

const actions = { viewratings: 'ratings', viewthreadmod: 'moderation', viewpayments: 'payments',
  viewwarning: 'warnings', commentmore: 'comments' } as const;
const credit = { id: 2, title: 'Fictional credits', unit: 'credits' };
const time = 1700000000;

export function createHistoryForum() {
  let mode: 'populated' | 'empty' | 'unsupported' | 'wrong-viewer' | 'wrong-target' | 'wrong-page' | 'duplicate-post' | 'wrong-proof-viewer' | 'native-comment' = 'populated';
  const handleRoute = ({ request, response, url, answer, record, actor, uid }: ForumRoute) => {
    if (url.pathname !== '/forum.php' || uid === '0') return false;
    const query = url.searchParams;
    const threadId = query.get('tid');
    const ajax = request.headers['x-requested-with'] === 'XMLHttpRequest';
    if (query.get('mod') === 'viewthread') {
      record('history-target', { threadId, page: query.get('page'), lean: query.get('tsdmapp') === 'json' && query.get('nodoc') === '1' });
      if (request.method !== 'GET' || threadId !== '42') { answer({ ok: 0 }, 404); return true; }
      const posts = query.get('page') === '3' ? [{ pid: 423 }, ...(mode === 'duplicate-post' ? [{ pid: 423 }] : [])] : [{ pid: 420 }];
      answer({ ok: 1, type: 'thread', schema: 15, uid: mode === 'wrong-proof-viewer' ? 202 : Number(uid), thread: { tid: 42, fid: 7 }, posts });
      return true;
    }
    const action = query.get('action') ?? '';
    if (query.get('mod') !== 'misc' || !Object.hasOwn(actions, action)) return false;
    const view = actions[action as keyof typeof actions];
    const postId = query.get('pid');
    const memberId = query.get('uid');
    const page = query.get('page');
    const structured = query.get('tsdmapp') === 'json';
    record('history-view', { view, threadId, postId, memberId, page, structured, ajax });
    if (request.method !== 'GET' || threadId !== '42') { answer({ ok: 0 }, 404); return true; }
    if (actor === 'B') { answer({ ok: 0, message: 'Restricted fixture ledger' }, 403); return true; }
    if (mode === 'unsupported') { answer('<html>Unknown history data</html>'); return true; }
    if (view === 'warnings') {
      if (!ajax || memberId !== '303') { answer({ ok: 0 }, 403); return true; }
      const html = mode === 'empty' ? '<div class="alert_error">指定帖子没有警告记录</div>' :
        '<table class="list"><thead><tr><th>操作者</th><th>时间</th><th>理由</th></tr></thead><tbody><tr><td>Fictional staff</td><td>2026-01-02</td><td>Fictional warning</td></tr></tbody></table>';
      response.writeHead(200, { 'Content-Type': 'text/xml' });
      response.end(`<?xml version="1.0"?><root><![CDATA[${html}]]></root>`);
      return true;
    }
    const data = { ok: 1, uid: mode === 'wrong-viewer' ? 202 : Number(uid), tid: mode === 'wrong-target' ? 43 : 42 };
    const empty = mode === 'empty';
    if (view === 'ratings') {
      answer({ ...data, type: 'ratings', schema: 48, pid: Number(postId), count: empty ? 0 : 1,
        logs: empty ? [] : [{ uid: 303, username: 'Fictional rater', credit, score: -3, dateline: time, reason: 'Fictional rating', digest: 0 }],
        totals: empty ? [] : [{ credit, score: -3 }] });
    } else if (view === 'moderation') {
      answer({ ...data, type: 'thread_mod', schema: 50, count: empty ? 0 : 1, reasons_public: 0,
        logs: empty ? [] : [{ operator: { uid: 303, label: 'Fictional staff', kind: 'member' }, dateline: time, action: 'CLS',
          action_text: 'Closed', expiration: 0, active: 1, unlimited: 1, magic: '', reason: 'Withheld fixture reason' }] });
    } else if (view === 'payments') {
      answer({ ...data, type: 'payments', schema: 51, credit, count: empty ? 0 : 1,
        logs: empty ? [] : [{ uid: 303, username: 'Fictional payer', dateline: time, amount: 5 }] });
    } else {
      if (!ajax || page !== '2') { answer({ ok: 0 }, 403); return true; }
      if (mode === 'native-comment') {
        answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'page', document:
          '<h3 class="psth">点评</h3><div class="pstl"><div class="psta"><a href="home.php?mod=space&amp;uid=303">Fictional commenter</a></div>' +
          '<div class="psti">Fictional native comment <span class="xg1"><span title="2026-01-02 12:00">Today</span></span></div></div>' +
          '<div class="pg"><strong>2</strong><span title="共 2 页"> / 2 页</span></div>' });
        return true;
      }
      answer({ ...data, type: 'comments', schema: 22, pid: Number(postId), page: mode === 'wrong-page' ? 1 : 2,
        pages: empty ? 1 : 2, count: empty ? 0 : 2, perpage: 1,
        comments: empty ? [] : [{ id: 90, authorid: 303, author: 'Fictional commenter', dateline: time,
          comment: 'Fictional comment', can_delete: 0 }] });
    }
    return true;
  };
  return { handleRoute, statusFields: { thread_lists: ['ratings', 'thread_mod', 'payments'] },
    setMode(value: typeof mode) { mode = value; }, state: () => ({ mode, visibleTo: 'A', restrictedFor: 'B' }) };
}
