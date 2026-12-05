import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { TradeClientOptions } from 'tsdm-sdk';
import type { VerifiedAccountAccess } from './send-evidence.mjs';
import { z } from 'zod';
import { assessPaidThread, buyPaidThread, observePendingPaidThread, type PaidThreadGuard, type PendingCreditEffect } from './paid-thread-purchase.mjs';
import { oneTimeCapInput, resolvePurchaseCap, type PurchaseCapReader } from './purchase-policy.mjs';

const paidThreadInput = {
  account: z.string().optional().describe('Select an approved acting account explicitly.'),
  threadId: z.string().regex(/^[1-9]\d*$/),
  oneTimeCap: oneTimeCapInput,
};

type AccountAccess = VerifiedAccountAccess & PurchaseCapReader;
type Result = Record<string, unknown> & { status: string };
type Request = Parameters<ToolCallback<typeof paidThreadInput>>[1];
type WithCreditEffect = (
  accountAccess: AccountAccess,
  config: { account: string | undefined; request: Request;
    onPending: (options: TradeClientOptions, uid: string, marker: PendingCreditEffect) => Promise<{ result: Result; settled?: boolean }> },
  run: (options: TradeClientOptions, uid: string, guard: PaidThreadGuard) => Promise<Result>,
) => Promise<Result>;

function toolResult(result: Result, successful: string[]): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
    ...(!successful.includes(result.status) && { isError: true }) };
}

export function registerPurchaseTools(server: McpServer, accountAccess: AccountAccess, withCreditEffect: WithCreditEffect) {
  server.registerTool('assess_paid_thread_purchase', {
    description: 'Check access and fresh purchase terms for the exact paid thread and selected account without paying.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: paidThreadInput,
  }, async ({ account, threadId, oneTimeCap }) => {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
      const assessment = await assessPaidThread(options, uid, threadId,
        () => resolvePurchaseCap(accountAccess, account, uid, oneTimeCap));
      const { status, ...details } = assessment.result;
      return { status, account, uid, threadId, ...details };
    });
    return toolResult(result, ['eligible', 'already_accessible']);
  });

  server.registerTool('buy_paid_thread', {
    description: 'Buy the exact paid thread for the selected account within its authorized cap, then verify the opening post.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: paidThreadInput,
  }, async ({ account, threadId, oneTimeCap }, request) => {
    const result = await withCreditEffect(accountAccess, { account, request,
      onPending: (options, uid, marker) => observePendingPaidThread(options, uid, account, threadId, marker),
    }, (options, uid, guard) => buyPaidThread(options, uid, account, threadId,
      () => resolvePurchaseCap(accountAccess, account, uid, oneTimeCap), guard));
    return toolResult(result, ['purchased', 'already_accessible', 'access_observed']);
  });
}
