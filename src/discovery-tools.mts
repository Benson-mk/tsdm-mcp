import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createForumClient, type Board, type BoardReadResult, type ContentNode, type ForumClient,
  type PostClientOptions, type SearchPage, type SearchResult, type Thread, type ThreadReadResult } from 'tsdm-sdk';
import { z } from 'zod';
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
const readOnly = { readOnlyHint: true, openWorldHint: true };
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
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

export function forumClient({ origin, session, transport }: PostClientOptions) {
  const verifiedSession = session();
  return createForumClient({ origin, transport: {
    async request(url) {
      if (!verifiedSession) throw new Error('Forum read requires a verified session.');
      const request = { method: 'GET', fresh: true, session: verifiedSession } as const;
      const response = await transport.request(url, request);
      if (!redirectStatuses.has(response.status)) return response;

      const destination = followReadRedirect(new URL(url), response.location);
      if (!destination) return { ...response, body: '', redirect: 'opaque' };
      const landed = await transport.request(destination.href, request);
      return { ...landed, redirect: redirectStatuses.has(landed.status) ? 'opaque' : 'followed' };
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

function searchView({ count, rows, searchId, sourceURL, nextURL, pages }: SearchPage, account: string | undefined, uid: string) {
  return {
    count,
    rows: rows.map(({ id, label, url, postId }) => ({ id, label, url, postId })),
    position: { account, uid, searchId, sourceURL, pages, nextURL },
  };
}

export function registerDiscoveryTools(server: McpServer, accountAccess: VerifiedAccountAccess) {
  async function read(account: string | undefined,
    invoke: (client: ForumClient, uid: string, origin: string) => DiscoveryResult | Promise<DiscoveryResult>): Promise<CallToolResult> {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid, reportWrongAccount): Promise<AccountBlock> => {
      const response = await invoke(forumClient(options), uid, options.origin);
      const viewer = 'account' in response ? response.account : undefined;
      if (viewer?.kind === 'member' && viewer.id !== uid) return { ...await reportWrongAccount(), uid };
      const base = { account, uid };
      if (response.kind === 'board' || response.kind === 'thread' || response.kind === 'search') {
        if (viewer?.kind !== 'member') return { status: 'identity_unverified', ...base };
        if (response.kind === 'board') return { status: 'ok', ...base, board: boardView(response.board) };
        if (response.kind === 'thread') return { status: 'ok', ...base, thread: threadView(response.thread, options.origin) };
        return { status: 'ok', ...base, search: searchView(response, account, uid) };
      }
      return { status: response.kind, ...base };
    });
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
      ...(result.status !== 'ok' && { isError: true }) };
  }

  const pageInput = { account: accountInput, url: urlInput };
  server.registerTool('read_forum_board', {
    description: 'Browse a board or follow a returned board page with the selected account.',
    annotations: readOnly, inputSchema: pageInput,
  }, ({ account, url }) => read(account, (client, _uid, origin) => client.readBoard(URL.parse(url, origin)?.href ?? url)));
  server.registerTool('read_forum_thread', {
    description: 'Read a thread page or open an exact post permalink with the selected account.',
    annotations: readOnly, inputSchema: pageInput,
  }, ({ account, url }) => read(account, (client, _uid, origin) => client.readThread(URL.parse(url, origin)?.href ?? url)));
  server.registerTool('search_forum', {
    description: 'Start a new discussion search. Starting can consume forum quota or credits.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: { account: accountInput, keyword: z.string().trim().min(1) },
  }, ({ account, keyword }) => read(account, (client) => client.submitSearch({ keyword })));
  server.registerTool('continue_forum_search', {
    description: 'Follow the next page or an offered URL in a search position this account received.',
    annotations: readOnly,
    inputSchema: { account: accountInput, position: positionInput, url: urlInput.optional() },
  }, ({ account, position, url }) => read(account, (client, uid) => {
    if (position.account !== account || position.uid !== uid) return { kind: 'invalid_search_position' };
    const prior: SearchPage = {
      ...position, kind: 'search', account: { kind: 'member', id: uid, name: '' },
      keyword: null, fullText: null, count: null, rows: [],
    };
    return client.continueSearch(prior, url);
  }));
}
