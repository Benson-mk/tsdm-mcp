import { isIP } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ForumClient, MemberLookup, MemberLookupResult, MemberProfile, MemberProfileResult } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

const memberInput = {
  account: z.string().optional().describe('Select an alias from list_approved_accounts.'),
  uid: z.union([z.string(), z.number()]).optional().describe('Positive decimal member UID. Supply exactly one of uid or username.'),
  username: z.string().optional().describe('Exact username, compared case-insensitively.'),
};
const readOnly = { readOnlyHint: true, openWorldHint: true };

function memberLookup({ uid, username }: { uid?: string | number; username?: string }): MemberLookup | undefined {
  if ((uid === undefined) === (username === undefined)) return;
  if (uid !== undefined) {
    if (typeof uid === 'number' && !Number.isSafeInteger(uid)) return;
    if (/^[1-9]\d*$/.test(String(uid))) return { id: String(uid) };
    return;
  }
  const name = username?.trim();
  if (name && name.length <= 100 && !/[\r\n\u2063\u2064]/.test(name)) return { username: name };
}

function toolResult(data: AccountBlock) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data,
    ...(data.status !== 'ok' && { isError: true }) };
}

function registrationIPResult(value: string | null) {
  const address = value?.trim();
  if (address && !address.includes('%') && isIP(address)) return { status: 'visible', address };
  if (address && /^(?:hidden|withheld|保密|不公开|不公開)$/i.test(address)) return { status: 'hidden' };
  return { status: 'unavailable' };
}

function privateAddressLabel(label: string | null) {
  const key = label?.toLowerCase().replace(/[\s_-]/g, '');
  return key !== undefined && /^(?:regip|registrationip|registeredip|lastip|lastvisitip|注册ip|註冊ip|上次访问ip|上次訪問ip)$/.test(key);
}

function visibleProfile({ activity, fields, stats, unread: _unread, ...profile }: MemberProfile) {
  const { registeredIP: _registeredIP, lastVisitIP: _lastVisitIP, ...publicActivity } = activity;
  return { ...profile, activity: publicActivity,
    fields: fields.filter(({ id, title }) => !privateAddressLabel(id) && !privateAddressLabel(title)),
    stats: { ...stats, credits: stats.credits.filter(({ title }) => !privateAddressLabel(title)) },
  };
}

export function registerProfileTools(server: McpServer, accountAccess: VerifiedAccountAccess) {
  async function read(input: { account?: string; uid?: string | number; username?: string },
    invoke: (client: ForumClient, lookup: MemberLookup) => Promise<MemberLookupResult | MemberProfileResult>,
    includeRegistrationIP = false) {
    const lookup = memberLookup(input);
    if (!lookup) return toolResult({ status: 'invalid_target' });
    const result = await accountAccess.withVerifiedAccount(input.account, async (options, uid, reportWrongAccount) => {
      const viewer = { account: input.account, uid };
      let response: MemberLookupResult | MemberProfileResult;
      try {
        response = await invoke(forumClient(options), lookup);
      } catch {
        return { status: 'unavailable', viewer };
      }
      if (response.account.kind === 'member' && response.account.id !== uid) return reportWrongAccount();
      if (response.kind === 'member' || response.kind === 'member-profile') {
        if (response.account.kind !== 'member') return { status: 'identity_unverified', viewer };
        const owner = { uid: response.member.id, username: response.member.name };
        if (response.kind === 'member') return { status: 'ok', viewer, owner };
        return { status: 'ok', viewer, owner, representation: response.representation, profile: visibleProfile(response.profile),
          ...(includeRegistrationIP && { registrationIP: registrationIPResult(response.profile.activity.registeredIP) }) };
      }
      const status = response.kind === 'invalid' ? 'identity_unverified' : response.kind === 'incomplete' ? 'unavailable' :
        response.kind === 'permission' ? 'hidden' : response.kind;
      return { status, viewer };
    });
    return toolResult(result);
  }

  server.registerTool('lookup_forum_member', {
    description: 'Resolve one exact username or member UID using the selected approved account.',
    inputSchema: memberInput, annotations: readOnly,
  }, (input) => read(input, (client, lookup) => client.lookupMember(lookup)));

  server.registerTool('read_forum_member_profile', {
    description: 'Read the exact member profile visible in the selected approved account’s ordinary forum session.',
    inputSchema: { ...memberInput,
      includeRegistrationIP: z.boolean().optional().describe('Request the registration IP only when the verified profile exposes it to this account.'),
    }, annotations: readOnly,
  }, (input) => read(input, (client, lookup) => client.readMemberProfile(lookup), input.includeRegistrationIP));
}
