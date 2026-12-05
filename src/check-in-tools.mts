import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createCreditsClient, type Attendance } from 'tsdm-sdk';
import { z } from 'zod';
import type { CreditAccountAccess, CreditEffectMarker, WithCreditEffect } from './credit-effects.mjs';
import { sendAnnotations, type AccountBlock } from './send-evidence.mjs';

const accountInput = z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.');
const feelings = z.enum(['kx', 'ng', 'ym', 'wl', 'nu', 'ch', 'fd', 'yl', 'shuai']);
const successful = new Set(['ok', 'checked-in', 'already-checked', 'attendance-observed']);

function toolResult(result: AccountBlock): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
    ...(!successful.has(result.status) && { isError: true }) };
}

function view({ checkedToday, canCheckIn, dayStart }: Attendance) {
  return { checkedToday, canCheckIn, ...(dayStart !== undefined && { dayStart }) };
}

export function registerCheckInTools(server: McpServer, accountAccess: CreditAccountAccess, withCreditEffect: WithCreditEffect) {
  server.registerTool('read_daily_attendance', {
    description: 'Inspect current attendance for the selected account.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: { account: accountInput },
  }, async ({ account }) => toolResult(await accountAccess.withVerifiedAccount(account, async (options, uid) => {
    const observed = await createCreditsClient(options).readAttendance();
    return observed.kind === 'attendance'
      ? { status: 'ok', account, uid, attendance: view(observed) }
      : { status: observed.kind, account, uid };
  })));

  server.registerTool('check_in_daily', {
    description: 'Deliberately check in for the selected account once, then inspect attendance.',
    annotations: sendAnnotations,
    inputSchema: { account: accountInput, feeling: feelings.default('kx'), message: z.string().default('') },
  }, async ({ account, feeling, message }, request) => {
    const result = await withCreditEffect(accountAccess, { account, request,
      async onPending(options, uid, marker) {
        if (marker.kind !== 'check-in' || marker.dayStart === undefined) return;
        const observed = await createCreditsClient(options).readAttendance();
        if (observed.kind === 'attendance' && observed.checkedToday && observed.dayStart === marker.dayStart) {
          return { settled: true, result: { status: 'attendance-observed', account, uid, attendance: view(observed) } };
        }
      },
    }, async (options, uid, guard) => {
      const marker: Extract<CreditEffectMarker, { kind: 'check-in' }> = { kind: 'check-in' };
      const client = createCreditsClient({ ...options, transport: guard.transport(marker) });
      const preflight = await client.prepareCheckIn();
      if (preflight.kind !== 'checkin-ready') {
        return { status: preflight.kind, account, uid, ...('attendance' in preflight && { attendance: view(preflight.attendance) }) };
      }
      marker.dayStart = preflight.form.dayStart;
      const submitted = await client.submitCheckIn(preflight.form, { feeling, message });
      if (['checked-in', 'already-checked', 'attendance-observed', 'refused'].includes(submitted.kind)) {
        guard.settle();
        return { status: submitted.kind, account, uid, ...('attendance' in submitted && { attendance: view(submitted.attendance) }) };
      }
      return guard.dispatched ? { status: 'unknown', account, uid, pendingEffect: marker.kind }
        : { status: submitted.kind, account, uid };
    });
    return toolResult(result);
  });
}
