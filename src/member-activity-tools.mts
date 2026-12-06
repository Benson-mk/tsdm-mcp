import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import { createPositionProof, positionProofInput } from './position-proof.mjs';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

const accountInput = z.string().optional().describe('Select an account alias returned by list_approved_accounts.');
const decimal = /^[1-9]\d*$/;
const idInput = z.string().regex(decimal);
const queryInput = z.union([
  z.strictObject({ kind: z.enum(['topics', 'replies']), memberId: idInput, boardId: idInput.optional() }),
  z.strictObject({ kind: z.literal('drafts'), boardId: idInput.optional() }),
]);
const positionFields = z.strictObject({ account: z.string(), uid: idInput, query: queryInput, nextURL: z.string().min(1) });
const positionInput = positionFields.extend({ proof: positionProofInput });
const readOnly = { readOnlyHint: true, openWorldHint: true };
type Query = z.infer<typeof queryInput>;
type Position = z.infer<typeof positionInput>;

function memberActivityURL(origin: string, query: Query) {
  const url = new URL('/home.php?mod=space&do=thread&view=me', origin);
  url.searchParams.set('type', query.kind === 'replies' ? 'reply' : 'thread');
  if (query.kind === 'drafts') url.searchParams.set('filter', 'save');
  else url.searchParams.set('uid', query.memberId);
  if (query.boardId) url.searchParams.set('fid', query.boardId);
  url.searchParams.sort();
  return url;
}

function offeredPage(address: string, original: URL) {
  const url = URL.parse(address, original);
  const page = url?.searchParams.get('page');
  if (!url || !page || !decimal.test(page) || [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)) return null;
  for (const key of ['page', 'tsdmapp', 'nodoc', 'tsdmpreview', 'tsdmv']) url.searchParams.delete(key);
  if (!url.searchParams.get('type')) url.searchParams.set('type', 'thread');
  if (url.searchParams.get('filter') === '') url.searchParams.delete('filter');
  url.searchParams.sort();
  return url.href === original.href ? page : null;
}

export function registerMemberActivityTools(server: McpServer, accountAccess: VerifiedAccountAccess) {
  const activityProof = createPositionProof();

  async function read(account: string | undefined, query: Query, position?: Position): Promise<CallToolResult> {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid, reportWrongAccount): Promise<AccountBlock> => {
      const base = { account, uid };
      const invalidPosition = { status: 'invalid_member_activity_position', ...base };
      const original = memberActivityURL(options.origin, query);
      let expectedPage = '1';
      if (position) {
        const { proof, ...fields } = position;
        if (fields.account !== account || fields.uid !== uid || !activityProof.matches(fields, proof)) return invalidPosition;
        const page = offeredPage(position.nextURL, original);
        if (!page) return invalidPosition;
        expectedPage = page;
      }
      const page = await forumClient(options).readMemberActivity(position?.nextURL ?? original.href, { viewerId: uid });
      if (page.account.kind === 'member' && page.account.id !== uid) return { ...await reportWrongAccount(), uid };
      if (page.kind !== 'member-activity') return { status: page.kind, ...base };
      if (page.account.kind !== 'member') return { status: 'identity_unverified', ...base };
      if (page.owner.id !== (query.kind === 'drafts' ? uid : query.memberId)) return { status: 'invalid', ...base };
      if (page.pages.current !== expectedPage) return position ? invalidPosition : { status: 'invalid', ...base };

      const { account: _viewer, kind: _kind, ...activity } = page;
      if (account !== undefined && activity.nextURL && offeredPage(activity.nextURL, original)) {
        const fields = positionFields.parse({ account, uid, query, nextURL: activity.nextURL });
        return { status: 'ok', ...base, activity, position: { ...fields, proof: activityProof.sign(fields) } };
      }
      return { status: 'ok', ...base, activity };
    });
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
      ...(result.status !== 'ok' && { isError: true }) };
  }

  server.registerTool('read_forum_member_activity', {
    description: 'List visible topics or replies by exact member UID, or list the acting account’s own drafts. An optional board ID scopes the listing.',
    annotations: readOnly,
    inputSchema: { account: accountInput, query: queryInput },
  }, ({ account, query }) => read(account, query));
  server.registerTool('continue_forum_member_activity', {
    description: 'Open the next member activity page with the same account and unchanged position from the running server.',
    annotations: readOnly,
    inputSchema: { account: accountInput, position: positionInput },
  }, ({ account, position }) => read(account, position.query, position));
}
