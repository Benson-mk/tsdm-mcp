import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { OnlineMembersQuery } from 'tsdm-sdk';
import { z } from 'zod';
import { accountInput, contactResult, memberClient, readOnly } from './contacts-tools.mjs';
import type { VerifiedAccountAccess } from './send-evidence.mjs';

const selectionInput = z.array(z.string().regex(/^[1-9]\d*$/)).min(1).max(100);

export function registerOnlineMemberTools(server: McpServer, access: VerifiedAccountAccess) {
  server.registerTool('read_online_members', {
    description: 'Read visible online members, online friends, or presence offered for selected member UIDs using an approved acting account.',
    annotations: readOnly,
    inputSchema: {
      account: accountInput,
      scope: z.enum(['members', 'friends', 'uids']).optional().describe('Defaults to the paginated members scope.'),
      page: z.number().optional().describe('Positive integer for the members scope only. Use the returned nextPage to continue.'),
      uids: z.array(z.string()).optional().describe('For the uids scope only. Supply 1–100 positive decimal UID strings.'),
    },
  }, async ({ account, scope = 'members', page, uids }) => {
    const selection = scope === 'uids' ? selectionInput.safeParse(uids) : null;
    const invalidPage = page !== undefined && (scope !== 'members' || !Number.isSafeInteger(page) || page < 1);
    if (invalidPage || (selection ? !selection.success : uids !== undefined)) {
      return contactResult({ status: 'invalid-input', phase: 'input' });
    }
    return contactResult(await access.withVerifiedAccount(account, async (options, uid) => {
      const viewer = { account, uid };
      const query: OnlineMembersQuery = selection?.success ? { accountId: uid, scope: 'uids', uids: selection.data } :
        scope === 'friends' ? { accountId: uid, scope } : { accountId: uid, scope: 'members', page };
      const result = await memberClient(options).readOnlineMembers(query);
      if (result.kind !== 'online-members') {
        return { status: result.kind, viewer, phase: result.phase, ...(result.diagnostics && { diagnostics: result.diagnostics }) };
      }
      if (result.accountId !== uid) return { status: 'session-changed', viewer, phase: 'list' };
      const { scope: listedScope, members, counts, seeInvisible } = result;
      const common = { status: 'ok', viewer, scope: listedScope, members, counts, seeInvisible };
      if (listedScope === 'members') {
        const { page, perPage, nextPage, total } = result;
        return { ...common, page, perPage, nextPage, total };
      }
      if (query.scope === 'uids') {
        const visible = new Set(members.map(({ id }) => id));
        return { ...common, unknownUids: [...new Set(query.uids)].filter((id) => !visible.has(id)) };
      }
      return common;
    }));
  });
}
