import { z } from 'zod';
import { assessPaidThread } from './paid-thread-purchase.mjs';
import { oneTimeCapInput, resolvePurchaseCap } from './purchase-policy.mjs';

export function registerPurchaseTools(server, accountAccess) {
  server.registerTool('assess_paid_thread_purchase', {
    description: 'Check access and fresh purchase terms for the exact paid thread and selected account without paying.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      account: z.string().optional().describe('Select an approved acting account explicitly.'),
      threadId: z.string().regex(/^[1-9]\d*$/),
      oneTimeCap: oneTimeCapInput,
    },
  }, async ({ account, threadId, oneTimeCap }) => {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
      const assessment = await assessPaidThread(options, uid, threadId,
        () => resolvePurchaseCap(accountAccess, account, uid, oneTimeCap));
      const { status, ...details } = assessment.result;
      return { status, account, uid, threadId, ...details };
    });
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
      ...(!['eligible', 'already_accessible'].includes(result.status) && { isError: true }) };
  });
}
