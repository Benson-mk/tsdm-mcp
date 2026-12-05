import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { createAccountAccess } from './forum-session.mjs';
import { createCreditsClient } from 'tsdm-sdk';
import { z } from 'zod';

const readOnly = { readOnlyHint: true, openWorldHint: true };

function toolResult(data: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    ...(isError && { isError: true }),
  };
}

export function registerAccountTools(server: McpServer, accountAccess: ReturnType<typeof createAccountAccess>) {
  server.registerTool('list_approved_accounts', {
    description: 'List forum accounts approved for this harness.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toolResult({ accounts: accountAccess.list() }));

  server.registerTool('recover_sign_in', {
    description: 'After the user authorizes sign-in recovery, verify a private browser session import or make one ordinary sign-in attempt after confirmed sign-out. Then start new work explicitly.',
    inputSchema: {
      account: z.string().optional().describe('Select a previously approved account explicitly.'),
      method: z.enum(['browser', 'ordinary']).describe('Use the user’s private browser export or deliberately retry ordinary sign-in.'),
    },
  }, async ({ account, method }) => {
    const result = await accountAccess.recoverSignIn(account, method);
    return toolResult(result, result.status !== 'verified');
  });

  server.registerTool('read_spendable_balance', {
    description: 'Read spendable 天使币 (tsb) for an explicitly selected approved forum account.',
    annotations: readOnly,
    inputSchema: {
      account: z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.'),
    },
  }, async ({ account }) => {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
      const balance = await createCreditsClient(options).readCreditBalance();
      if (balance.kind === 'session-changed' ||
          (balance.kind === 'refused' && (balance.code === 'login' || balance.code === '401'))) {
        return { status: 'session_interrupted', account, dispatch: 'possible' };
      }
      if (balance.kind === 'network') return { status: 'outcome_unknown', account, dispatch: 'possible' };
      if (balance.kind !== 'credit-balance' || balance.memberId !== uid) {
        return { status: 'balance_unavailable', account };
      }
      const credits = balance.credits.filter(({ title }) => title === '天使币');
      if (credits.length !== 1) return { status: 'balance_unavailable', account };
      return { status: 'ok', account, uid, amount: credits[0].value, creditType: 'tsb', creditName: '天使币' };
    });
    return toolResult(result, result.status !== 'ok');
  });
}
