import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ForumClient } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

const accountInput = z.string().optional().describe('Select an account alias returned by list_approved_accounts.');
const urlInput = z.string().min(1);
const viewInput = z.enum(['homepage', 'guide', 'tags', 'rankings', 'statistics', 'trend']);
const positionFields = z.strictObject({ account: z.string(), uid: z.string(), sourceURL: urlInput, nextURL: urlInput });
const positionInput = positionFields.extend({ proof: z.string().regex(/^[a-f0-9]{64}$/) });
const invalidPosition = { kind: 'invalid_guide_position' } as const;
const readOnly = { readOnlyHint: true, openWorldHint: true };
type View = z.infer<typeof viewInput>;
type DiscoveryResult = Awaited<ReturnType<ForumClient['readHomepage' | 'readGuide' | 'readTags' |
  'readRankings' | 'readStatistics' | 'readTrend']>>;
type ReadResult = DiscoveryResult | typeof invalidPosition | { kind: 'trend_unavailable' };
type GuidePosition = z.infer<typeof positionFields>;

function guideQuery(url: string) {
  const query = new URL(url);
  query.searchParams.delete('page');
  for (const key of ['fid', 'filter', 'searchkey']) {
    if (query.searchParams.get(key) === '') query.searchParams.delete(key);
  }
  if (query.searchParams.get('view') === 'my' && !query.searchParams.get('type')) query.searchParams.set('type', 'thread');
  query.searchParams.sort();
  return query.href;
}

async function readView(client: ForumClient, origin: string, uid: string, view: View, url?: string): Promise<ReadResult> {
  switch (view) {
    case 'homepage': return client.readHomepage(url === undefined ? undefined : URL.parse(url, origin)?.href ?? url);
    case 'guide': return client.readGuide(url);
    case 'tags': return client.readTags(url);
    case 'rankings': return client.readRankings(url ?? '/misc.php?mod=ranklist&type=member&view=credit');
    case 'statistics': return client.readStatistics(url);
    case 'trend': {
      const page = await client.readStatistics(url ?? '/misc.php?mod=stat&op=trend');
      if (page.kind !== 'statistics' || page.account.kind === 'guest' ||
          (page.account.kind === 'member' && page.account.id !== uid)) return page;
      return page.trendURL ? client.readTrend(page) : { kind: 'trend_unavailable' };
    }
  }
}

export function registerDiscoveryViewTools(server: McpServer, accountAccess: VerifiedAccountAccess) {
  // The harness keeps the position. A process-local key verifies it without keeping a record of prior reads.
  const guideKey = randomBytes(32);
  const sign = ({ account, uid, sourceURL, nextURL }: GuidePosition) =>
    createHmac('sha256', guideKey).update(JSON.stringify([account, uid, sourceURL, nextURL])).digest();
  async function read(account: string | undefined,
    invoke: (client: ForumClient, uid: string, origin: string) => Promise<ReadResult>): Promise<CallToolResult> {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid, reportWrongAccount): Promise<AccountBlock> => {
      const response = await invoke(forumClient(options), uid, options.origin);
      const base = { account, uid };
      if (!('account' in response)) return { status: response.kind, ...base };
      const { account: viewer, ...view } = response;
      if (viewer.kind === 'member' && viewer.id !== uid) return { ...await reportWrongAccount(), uid };
      if ('message' in view) return { status: view.kind, ...base };
      if (viewer.kind === 'guest') return { status: 'login', ...base };
      if (view.kind === 'guide' && account !== undefined && view.nextURL && guideQuery(view.sourceURL) === guideQuery(view.nextURL)) {
        const position = { account, uid, sourceURL: view.sourceURL, nextURL: view.nextURL };
        return { status: 'ok', ...base, view, position: { ...position, proof: sign(position).toString('hex') } };
      }
      return { status: 'ok', ...base, view };
    });
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
      ...(result.status !== 'ok' && { isError: true }) };
  }

  server.registerTool('read_forum_discovery', {
    description: 'Read the forum homepage, guide, tags, rankings, statistics or a trend chart offered by a statistics page. Use a same-forum URL for a specific scope.',
    annotations: readOnly,
    inputSchema: { account: accountInput, view: viewInput, url: urlInput.optional() },
  }, ({ account, view, url }) => read(account, (client, uid, origin) => readView(client, origin, uid, view, url)));

  server.registerTool('continue_forum_guide', {
    description: 'Read the next guide page using the unchanged position returned for this account by the running server.',
    annotations: readOnly,
    inputSchema: z.strictObject({ account: accountInput, position: positionInput }),
  }, ({ account, position }) => read(account, async (client, uid) => {
    if (position.account !== account || position.uid !== uid ||
        !timingSafeEqual(sign(position), Buffer.from(position.proof, 'hex'))) return invalidPosition;
    const page = await client.readGuide(position.nextURL);
    if (page.kind === 'guide' && page.pages.current !== new URL(position.nextURL).searchParams.get('page')) return invalidPosition;
    return page;
  }));
}
