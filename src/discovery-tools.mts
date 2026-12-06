import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createForumClient, type Board, type BoardReadResult, type ContentNode, type ForumClient,
  type PostClientOptions, type SearchPage, type SearchQuery, type SearchResult, type Thread, type ThreadReadResult } from 'tsdm-sdk';
import { z } from 'zod';
import { forumRedirectStatuses } from './forum-session.mjs';
import type { ReadHandoffs } from './read-handoff.mjs';
import { createPositionProof, positionProofInput } from './position-proof.mjs';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

export type VerifiedForumOptions = Parameters<Parameters<VerifiedAccountAccess['withVerifiedAccount']>[1]>[0];
type DiscoveryResult = BoardReadResult | ThreadReadResult | SearchResult | { kind: 'invalid_search_position' };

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
const searchQueryInput = z.strictObject({
  keyword: z.string().trim().min(1).optional(),
  authorName: z.string().trim().min(1).optional(),
  authorId: z.string().regex(numericId).optional(),
  boardIds: z.array(z.string().regex(numericId)).optional(),
  sinceSeconds: z.number().int().nonnegative().optional(),
  fullText: z.boolean().optional(),
  orderBy: z.enum(['lastpost', 'dateline', 'replies', 'views']).optional(),
  ascending: z.boolean().optional(),
});
const filteredPositionFields = z.strictObject({
  kind: z.literal('filtered_search'),
  account: positionInput.shape.account,
  uid: positionInput.shape.uid,
  query: searchQueryInput,
  fullText: z.boolean().nullable(),
  results: positionInput.omit({ account: true, uid: true }),
});
const filteredPositionInput = filteredPositionFields.extend({ proof: positionProofInput });
const invalidSearchPosition = { kind: 'invalid_search_position' } as const;
const readOnly = { readOnlyHint: true, openWorldHint: true };
const searchResultKeys = new Set(['mod', 'searchid', 'orderby', 'ascdesc', 'searchsubmit', 'page', 'tsdmapp', 'nodoc', 'tsdmpreview', 'tsdmv']);

function followReadRedirect(source: URL, location?: string) {
  const next = location && URL.parse(location, source);
  if (!next || next.origin !== source.origin || next.username || next.password) return null;
  const query = next.searchParams;
  if ([...query.keys()].some((key) => query.getAll(key).length !== 1)) return null;

  if (source.pathname === '/search.php' && source.searchParams.get('mod') === 'forum') {
    const priorId = source.searchParams.get('searchid');
    const resultId = query.get('searchid');
    return next.pathname === '/search.php' && !next.hash && query.get('mod') === 'forum' &&
      numericId.test(resultId ?? '') && (!priorId || sameSearchScope(next.href, source.href, source.origin, priorId)) &&
      query.get('searchsubmit') === 'yes' &&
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

export function forumClient({ origin, session, transport }: PostClientOptions) {
  const verifiedSession = session();
  return createForumClient({ origin, transport: {
    async request(url) {
      if (!verifiedSession) throw new Error('Forum read requires a verified session.');
      const request = { method: 'GET', fresh: true, session: verifiedSession } as const;
      const response = await transport.request(url, request);
      if (!forumRedirectStatuses.has(response.status)) return response;

      const destination = followReadRedirect(new URL(url), response.location);
      if (!destination) return { ...response, body: '', redirect: 'opaque' };
      const landed = await transport.request(destination.href, request);
      // Fetch strips fragments from response URLs. Restore only the fragment from the approved Location
      // for this exact landing, so the SDK can bind a failed read to the requested post.
      const landedURL = landed.redirect === 'none' && destination.hash && landed.url === destination.href.split('#', 1)[0]
        ? destination.href : landed.url;
      const redirect = landed.redirect === 'opaque' || forumRedirectStatuses.has(landed.status) ? 'opaque' : 'followed';
      return { ...landed, url: landedURL, redirect };
    },
  } });
}

function boardView({ id, title, pages, threads }: Board) {
  return { id, title, pages, threads: threads.map(({ id, label, url }) => ({ id, label, url })) };
}

function isAttachmentAddress(address: string, origin: string) {
  const url = URL.parse(address, origin);
  return url?.origin === origin && url.pathname === '/forum.php' && url.searchParams.get('mod') === 'attachment';
}

function publicThreadContent(nodes: readonly ContentNode[], origin: string): ContentNode[] {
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

function threadView({ id, title, pages, target, posts }: Thread, origin: string) {
  return { id, title, pages, target, posts: posts.map(({ id, authorId, content, url, restriction, promoted }) => ({
    id, authorId, content: publicThreadContent(content, origin), url, ...(restriction && { restriction }), ...(promoted && { promoted }),
  })) };
}

function searchScope(address: string, origin: string, searchId: string) {
  const url = URL.parse(address, origin);
  if (!url || url.origin !== origin || url.username || url.password || url.hash || url.pathname !== '/search.php') return null;
  const query = url.searchParams;
  if (query.get('mod') !== 'forum' || query.get('searchid') !== searchId || query.get('searchsubmit') !== 'yes' ||
      [...query.keys()].some((key) => !searchResultKeys.has(key) || query.getAll(key).length !== 1)) return null;
  return { order: query.get('orderby') || 'lastpost', direction: query.get('ascdesc') || 'desc' };
}

function sameSearchScope(address: string, sourceURL: string, origin: string, searchId: string) {
  const current = searchScope(address, origin, searchId);
  const original = searchScope(sourceURL, origin, searchId);
  return current && original && current.order === original.order && current.direction === original.direction;
}

function matchesSearchQuery(page: SearchPage, query: SearchQuery, origin: string) {
  const scope = searchScope(page.sourceURL, origin, page.searchId);
  return scope && (query.orderBy === undefined || query.orderBy === scope.order) &&
    (query.ascending === undefined || scope.direction === (query.ascending ? 'asc' : 'desc')) &&
    (query.keyword === undefined || page.keyword === null || query.keyword === page.keyword.trim());
}

function searchView({ count, rows, searchId, sourceURL, nextURL, pages }: SearchPage, account: string | undefined, uid: string) {
  return {
    count,
    rows: rows.map(({ id, label, url, postId }) => ({ id, label, url, postId })),
    position: { account, uid, searchId, sourceURL, pages, nextURL },
  };
}

export function registerDiscoveryTools(server: McpServer, accountAccess: VerifiedAccountAccess, handoffRead: ReadHandoffs) {
  const searchProof = createPositionProof();
  async function read(account: string | undefined,
    invoke: (client: ForumClient, uid: string, origin: string) => DiscoveryResult | Promise<DiscoveryResult>,
    filtered?: { query: SearchQuery; fullText?: boolean | null }, challengeHandoff?: boolean): Promise<CallToolResult> {
    const result = await accountAccess.withVerifiedAccount(account, async (verified, uid, reportWrongAccount, capture) => handoffRead(challengeHandoff, verified, capture, async (options): Promise<AccountBlock> => {
      const response = await invoke(forumClient(options), uid, options.origin);
      const viewer = 'account' in response ? response.account : undefined;
      if (viewer?.kind === 'member' && viewer.id !== uid) return { ...await reportWrongAccount(), uid };
      const base = { account, uid };
      if (response.kind === 'board' || response.kind === 'thread' || response.kind === 'search') {
        if (viewer?.kind !== 'member') return { status: 'identity_unverified', ...base };
        if (response.kind === 'board') return { status: 'ok', ...base, board: boardView(response.board) };
        if (response.kind === 'thread') return { status: 'ok', ...base, thread: threadView(response.thread, options.origin) };
        const search = searchView(response, account, uid);
        if (!filtered) return { status: 'ok', ...base, search };
        const { query, fullText } = filtered;
        if (!matchesSearchQuery(response, query, options.origin) ||
            (fullText != null && response.fullText !== null && fullText !== response.fullText)) {
          return { status: invalidSearchPosition.kind, ...base };
        }
        const { searchId, sourceURL, pages, nextURL } = search.position;
        const fields = filteredPositionFields.parse({ kind: 'filtered_search', account, uid, query,
          fullText: fullText ?? response.fullText, results: { searchId, sourceURL, pages, nextURL } });
        return { status: 'ok', ...base, search: { ...search, fullText: response.fullText,
          position: { ...fields, proof: searchProof.sign(fields) } } };
      }
      const diagnostics = 'diagnostics' in response ? response.diagnostics : undefined;
      return { status: response.kind, ...base, ...(diagnostics && { diagnostics }) };
    }));
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
      ...(result.status !== 'ok' && { isError: true }) };
  }

  const pageInput = { account: accountInput, url: urlInput, challengeHandoff: z.boolean().optional().describe('Offer a browser handoff to a participating harness after a qualified challenge.') };
  server.registerTool('read_forum_board', {
    description: 'Browse a board or follow a returned board page with the selected account.',
    annotations: readOnly, inputSchema: pageInput,
  }, ({ account, url, challengeHandoff }) => read(account, (client, _uid, origin) => client.readBoard(URL.parse(url, origin)?.href ?? url), undefined, challengeHandoff));
  server.registerTool('read_forum_thread', {
    description: 'Read a thread page or open an exact post permalink with the selected account.',
    annotations: readOnly, inputSchema: pageInput,
  }, ({ account, url, challengeHandoff }) => read(account, (client, _uid, origin) => client.readThread(URL.parse(url, origin)?.href ?? url), undefined, challengeHandoff));
  server.registerTool('search_forum', {
    description: 'Start a new discussion search. Starting can consume forum quota or credits.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: { account: accountInput, ...searchQueryInput.shape },
  }, ({ account, ...query }) => {
    const filtered = Object.entries(query).some(([field, value]) => field !== 'keyword' && value !== undefined);
    return read(account, (client) => client.submitSearch(query), filtered ? { query } : undefined);
  });
  server.registerTool('continue_forum_search', {
    description: 'Follow the next page or an offered URL in a search position this account received.',
    annotations: readOnly,
    inputSchema: { account: accountInput, position: z.union([filteredPositionInput, positionInput]), url: urlInput.optional() },
  }, ({ account, position, url }) => {
    const results = 'kind' in position ? position.results : position;
    const filtered = 'kind' in position ? position : undefined;
    return read(account, async (client, uid, origin) => {
      if (position.account !== account || position.uid !== uid) return invalidSearchPosition;
      if (filtered) {
        const { proof, ...fields } = filtered;
        if (!searchProof.matches(fields, proof)) return invalidSearchPosition;
      }
      const destination = url ?? results.nextURL;
      if (!destination || !results.pages.links.some((link) => link.url === destination) ||
          !sameSearchScope(destination, results.sourceURL, origin, results.searchId)) return invalidSearchPosition;
      const prior: SearchPage = {
        ...results, kind: 'search', account: { kind: 'member', id: uid, name: '' },
        keyword: filtered?.query.keyword ?? null, fullText: filtered?.fullText ?? null, count: null, rows: [],
      };
      const page = await client.continueSearch(prior, destination);
      if (page.kind !== 'search') return page;
      const expectedPage = new URL(destination, origin).searchParams.get('page') || '1';
      if (!sameSearchScope(page.sourceURL, results.sourceURL, origin, results.searchId) ||
          (filtered && page.pages.current !== expectedPage)) return invalidSearchPosition;
      return page;
    }, filtered);
  });
}
