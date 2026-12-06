import type { ForumRoute } from './forum.mts';

export function createMemberActivityFixture() {
  const listings = {
    thread: [{ tid: 401, subject: 'Finding Jupiter' }, { tid: 402, subject: 'Finding Saturn' }],
    reply: [{ tid: 401, pid: 501, subject: 'Finding Jupiter' }, { tid: 402, pid: 502, subject: 'Finding Saturn' }],
    draft: { A: [{ tid: 71, subject: 'Unpublished A' }, { tid: 73, subject: 'Another unpublished A topic' }], B: [{ tid: 72, subject: 'Unpublished B' }] },
  };
  let fault: 'owner' | 'viewer' | 'page' | undefined;
  function handleRoute({ request, url, actor, uid, record, answer }: ForumRoute) {
    const params = url.searchParams;
    if (request.method !== 'GET' || url.pathname !== '/home.php' || params.get('mod') !== 'space' ||
        params.get('do') !== 'thread' || params.get('view') !== 'me' || (actor !== 'A' && actor !== 'B')) return false;
    const filter = params.get('filter') ?? '';
    const kind = filter === 'save' ? 'draft' : params.get('type') === 'reply' ? 'reply' : 'thread';
    const target = params.get('uid');
    const boardId = params.get('fid');
    const requestedPage = Number(params.get('page') ?? '1');
    record('member-activity', { kind, target, boardId, page: requestedPage, representation: params.get('tsdmapp') });
    const owner = fault === 'owner' ? '606' : target ?? uid;
    const viewer = fault === 'viewer' ? '202' : uid;
    const page = fault === 'page' ? 1 : requestedPage;
    const entries = kind === 'draft' ? listings.draft[actor] : listings[kind];
    const threads = entries.slice(page - 1, page).map((topic) => ({ ...topic, fid: Number(boardId ?? '7'), forum: 'Night sky' }));
    answer({ ok: 1, uid: Number(viewer), type: 'mythread', schema: 9, owner: { uid: Number(owner), username: `Member ${owner}` },
      self: Number(owner === viewer), view: 'me', kind, filter, fid: Number(boardId), page, pages: entries.length,
      has_next: Number(page < entries.length), hidden: kind === 'reply' ? 1 : 0, threads });
    fault = undefined;
    return true;
  }
  return { handleRoute, state: () => structuredClone(listings), setFault(next: typeof fault) { fault = next; } };
}
