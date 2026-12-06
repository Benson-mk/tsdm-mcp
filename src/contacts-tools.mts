import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMemberClient, type MemberRequest } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient, type VerifiedForumOptions } from './discovery-tools.mjs';
import type { VerifiedAccountAccess } from './send-evidence.mjs';

export const accountInput = z.string().optional().describe('Select an account returned by list_approved_accounts.');
export const groupInput = z.string().regex(/^\d{1,3}$/).describe('A group ID offered by the forum.');
export const readOnly = { readOnlyHint: true, openWorldHint: true };
const successful = new Set(['ok', 'atplus', 'native', 'ready', 'request-sent', 'approved', 'pending', 'already-friends']);

export function contactResult(data: Record<string, unknown> & { status: string }): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(!successful.has(data.status) && { isError: true }) };
}

type MemberTransport = { request(url: string, request: MemberRequest): ReturnType<VerifiedForumOptions['transport']['request']> };

export function memberClient({ origin, session, transport }: VerifiedForumOptions,
  wrap?: (transport: MemberTransport) => MemberTransport) {
  const verified = session();
  const adapter: MemberTransport = {
    request(url, request) {
      if (!verified || request.session !== verified.continuity) throw new Error('Member request requires the verified session.');
      const headers = new Headers();
      if (new URL(url).searchParams.get('inajax') === '1') headers.set('X-Requested-With', 'XMLHttpRequest');
      return transport.request(url, { ...request, session: verified, headers });
    },
  };
  return createMemberClient({ origin, session: () => verified?.continuity ?? null, transport: wrap?.(adapter) ?? {
    request(url, request) {
      if (request.effect === true || (request.method === 'POST' && request.effect !== false)) {
        throw new Error('A contact read cannot dispatch an effect.');
      }
      return adapter.request(url, request);
    },
  } });
}

export function registerContactTools(server: McpServer, access: VerifiedAccountAccess) {
  server.registerTool('list_forum_friends', {
    description: 'List one page of visible friends and offered friend groups for the selected account.',
    annotations: readOnly,
    inputSchema: { account: accountInput, groupId: groupInput.optional(), page: z.int().positive().optional() },
  }, async ({ account, groupId, page }) => contactResult(await access.withVerifiedAccount(account, async (options, uid) => {
    const result = await forumClient(options).readFriends({ scope: 'own', accountId: uid, groupId, page });
    const identity = { account, uid };
    if (result.kind !== 'friends') return { status: result.kind, ...identity };
    if (result.account.kind !== 'member' || result.account.id !== uid || result.ownerId !== uid) {
      return { status: 'stale', ...identity };
    }
    return { status: 'ok', ...identity, page: result.page, nextPage: result.nextPage, members: result.members, groups: result.groups };
  })));

  server.registerTool('list_mention_suggestions', {
    description: 'Load forum-provided mention suggestions for the selected account. Native suggestions contain names only.',
    annotations: readOnly, inputSchema: { account: accountInput },
  }, async ({ account }) => contactResult(await access.withVerifiedAccount(account, async (options, uid) => {
    const { kind: status, ...suggestions } = await memberClient(options).loadMentionCandidates(uid);
    return { status, account, uid, ...suggestions };
  })));

  server.registerTool('search_mention_members', {
    description: 'Search mention candidates by exact username or numeric UID for the selected account.',
    annotations: readOnly, inputSchema: { account: accountInput, query: z.string().trim().min(1).max(100) },
  }, async ({ account, query }) => contactResult(await access.withVerifiedAccount(account, async (options, uid) => {
    const result = await memberClient(options).searchMentionMembers(uid, query);
    if (result.kind !== 'members') return { status: result.kind, account, uid };
    const numeric = /^\d+$/.test(query);
    const members = result.members.filter((member) => numeric ? member.id === query : member.name === query);
    return { status: 'ok', account, uid, members };
  })));
}
