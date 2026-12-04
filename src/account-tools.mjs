import { createCreditsClient } from 'tsdm-sdk';
import { z } from 'zod';

const readOnly = { readOnlyHint: true, openWorldHint: true };

function toolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    ...(isError && { isError: true }),
  };
}

export function registerAccountTools(server, accountAccess) {
  server.registerTool('list_approved_accounts', {
    description: 'List forum accounts approved for this harness.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toolResult({ accounts: accountAccess.list() }));

  server.registerTool('read_spendable_balance', {
    description: 'Read spendable 天使币 (tsb) for an explicitly selected approved forum account.',
    annotations: readOnly,
    inputSchema: {
      account: z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.'),
    },
  }, async ({ account }) => {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
      const balance = await createCreditsClient(options).readCreditBalance();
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
