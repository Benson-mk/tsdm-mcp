import { createForumClient } from 'tsdm-sdk';
import { z } from 'zod';

const accountInput = z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.');
const urlInput = z.string().min(1);
const numericId = /^[1-9]\d*$/;
const positionInput = z.object({
  account: z.string(),
  uid: z.string().regex(numericId),
  searchId: z.string().regex(numericId),
  sourceURL: urlInput,
  nextURL: urlInput.nullable(),
  pages: z.object({
    current: z.string(),
    total: z.string().optional(),
    links: z.array(z.object({ label: z.string(), url: urlInput })),
  }),
});
const readOnly = { readOnlyHint: true, openWorldHint: true };
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const searchResultKeys = new Set(['mod', 'searchid', 'orderby', 'ascdesc', 'searchsubmit', 'page', 'tsdmapp', 'nodoc', 'tsdmpreview', 'tsdmv']);

function followReadRedirect(source, location) {
  const next = location && URL.parse(location, source);
  if (!next || next.origin !== source.origin || next.username || next.password) return null;
  const query = next.searchParams;
  if ([...query.keys()].some((key) => query.getAll(key).length !== 1)) return null;

  if (source.pathname === '/search.php' && source.searchParams.get('mod') === 'forum') {
    const priorId = source.searchParams.get('searchid');
    const resultId = query.get('searchid');
    return next.pathname === '/search.php' && !next.hash && query.get('mod') === 'forum' &&
      numericId.test(resultId ?? '') && (!priorId || resultId === priorId) && query.get('searchsubmit') === 'yes' &&
      [...query.keys()].every((key) => searchResultKeys.has(key)) ? next : null;
  }

  const requested = source.searchParams;
  if (source.pathname !== '/forum.php' || requested.get('mod') !== 'redirect' || requested.get('goto') !== 'findpost') return null;
  const threadId = requested.get('ptid');
  const postId = requested.get('pid');
  return next.pathname === '/forum.php' && query.get('mod') === 'viewthread' &&
    numericId.test(threadId ?? '') && query.get('tid') === threadId && numericId.test(postId ?? '') &&
    (!next.hash || next.hash === `#pid${postId}`) && (!query.has('viewpid') || query.get('viewpid') === postId)
    ? next : null;
}

export function forumClient({ origin, session, transport }) {
  const verifiedSession = session();
  return createForumClient({ origin, transport: {
    async request(url, { fresh }) {
      const request = { method: 'GET', fresh, session: verifiedSession };
      const response = await transport.request(url, request);
      if (!redirectStatuses.has(response.status)) return response;

      const destination = followReadRedirect(new URL(url), response.location);
      if (!destination) return { ...response, body: '', redirect: 'opaque' };
      const landed = await transport.request(destination.href, request);
      return { ...landed, redirect: redirectStatuses.has(landed.status) ? 'opaque' : 'followed' };
    },
  } });
}

function boardView({ id, title, pages, threads }) {
  return { id, title, pages, threads: threads.map(({ id, label, url }) => ({ id, label, url })) };
}

function isAttachmentAddress(address, origin) {
  const url = URL.parse(address, origin);
  return url?.origin === origin && url.pathname === '/forum.php' && url.searchParams.get('mod') === 'attachment';
}

function publicThreadContent(nodes, origin) {
  return nodes.map((node) => {
    if (node.kind === 'text') return node;
    const children = publicThreadContent(node.children, origin);
    if (node.kind === 'unsupported') {
      const { media, ...rest } = node;
      return { ...rest, ...(media && !isAttachmentAddress(media.url, origin) && { media }), children };
    }
    const attributes = Object.fromEntries(Object.entries(node.attributes).filter(([, value]) => !isAttachmentAddress(value, origin)));
    return { ...node, attributes, children };
  });
}

function threadView({ id, title, pages, target, posts }, _account, _uid, origin) {
  return { id, title, pages, target, posts: posts.map(({ id, authorId, content, url, restriction, promoted }) => ({
    id, authorId, content: publicThreadContent(content, origin), url, ...(restriction && { restriction }), ...(promoted && { promoted }),
  })) };
}

function searchView({ count, rows, searchId, sourceURL, nextURL, pages }, account, uid) {
  return {
    count,
    rows: rows.map(({ id, label, url, postId }) => ({ id, label, url, postId })),
    position: { account, uid, searchId, sourceURL, pages, nextURL },
  };
}

export function registerDiscoveryTools(server, accountAccess) {
  function register(name, description, inputSchema, kind, invoke, project, annotations = readOnly) {
    server.registerTool(name, { description, annotations, inputSchema: { account: accountInput, ...inputSchema } }, async (input) => {
      const { account } = input;
      const result = await accountAccess.withVerifiedAccount(account, async (options, uid, reportWrongAccount) => {
        const response = await invoke(forumClient(options), input, uid, options.origin);
        if (response.account?.kind === 'member' && response.account.id !== uid) return { ...await reportWrongAccount(), uid };
        if (response.kind !== kind) return { status: response.kind, account, uid };
        if (response.account.kind !== 'member') return { status: 'identity_unverified', account, uid };
        return { status: 'ok', account, uid, [kind]: project(kind === 'search' ? response : response[kind], account, uid, options.origin) };
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
        ...(result.status !== 'ok' && { isError: true }) };
    });
  }

  register('read_forum_board', 'Browse a board or follow a returned board page with the selected account.',
    { url: urlInput }, 'board', (client, { url }, _uid, origin) => client.readBoard(URL.parse(url, origin)?.href ?? url), boardView);
  register('read_forum_thread', 'Read a thread page or open an exact post permalink with the selected account.',
    { url: urlInput }, 'thread', (client, { url }, _uid, origin) => client.readThread(URL.parse(url, origin)?.href ?? url), threadView);
  register('search_forum', 'Start a new discussion search. Starting can consume forum quota or credits.',
    { keyword: z.string().trim().min(1) }, 'search', (client, { keyword }) => client.submitSearch({ keyword }), searchView,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  register('continue_forum_search', 'Follow the next page or an offered URL in a search position this account received.',
    { position: positionInput, url: urlInput.optional() }, 'search', (client, { account, position, url }, uid) => {
      if (position.account !== account || position.uid !== uid) return { kind: 'invalid_search_position' };
      return client.continueSearch({ ...position, account: { kind: 'member', id: uid } }, url);
    }, searchView);
}
