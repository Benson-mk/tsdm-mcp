#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { loadConfiguration } from './config.mjs';
import { verificationAddress } from './read-handoff.mjs';
import { verifyInVisibleBrowser } from './verification-browser.mjs';
const toolName = z.enum(['read_forum_board', 'read_forum_thread', 'scan_unread_notices']);
const handoffSchema = z.object({ id: z.uuid(), url: z.string(), expiresInSeconds: z.number().positive().max(180) });
const dataSchema = z.record(z.string(), z.unknown());
export async function runParticipatingRead(call, tool, input, origin, browser) {
    toolName.parse(tool);
    const result = await call(tool, { ...input, challengeHandoff: true });
    const { handoff, ...initial } = dataSchema.parse(result.structuredContent);
    if (handoff === undefined)
        return initial;
    const parsed = handoffSchema.safeParse(handoff);
    if (!parsed.success)
        return { ...initial, recovery: { status: 'unresolved', reason: 'invalid_handoff', retried: false } };
    const target = verificationAddress(parsed.data.url, origin);
    const budgetMs = Math.min(browser.budgetMs ?? 150_000, parsed.data.expiresInSeconds * 1000 - 10_000);
    const outcome = target && budgetMs > 0
        ? await verifyInVisibleBrowser(target, { ...browser, budgetMs }) : 'unresolved';
    try {
        const response = await call('finish_forum_read_handoff', { handoffId: parsed.data.id,
            outcome: outcome === 'returned' ? 'returned' : 'cancelled' });
        const data = dataSchema.parse(response.structuredContent);
        if (outcome === 'returned' && data.status !== 'handoff_unavailable')
            return data;
        const reason = outcome === 'returned' ? 'handoff_unavailable' : outcome;
        return { ...initial, recovery: { status: 'unresolved', reason, retried: false } };
    }
    catch {
        return { ...initial, recovery: { status: 'unresolved', reason: 'handoff_response_lost', retried: null } };
    }
}
async function main() {
    const [name, raw, extra] = process.argv.slice(2);
    const executable = process.env.TSDM_BROWSER_EXECUTABLE;
    if (!name || !raw || extra !== undefined || !executable) {
        console.error('Set TSDM_BROWSER_EXECUTABLE to a Chromium executable and pass an eligible read tool name and JSON input.');
        return 2;
    }
    const tool = toolName.parse(name);
    const input = dataSchema.parse(JSON.parse(raw));
    const { origin } = await loadConfiguration(process.env);
    if (!origin)
        throw new Error('No approved forum origin');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined &&
        ['TSDM_ACCOUNT_POOL', 'TSDM_HARNESS_APPROVALS', 'NODE_EXTRA_CA_CERTS'].includes(key)));
    const launcher = fileURLToPath(new URL('./stdio.mjs', import.meta.url));
    const transport = new StdioClientTransport({ command: process.execPath, args: [launcher], env, stderr: 'ignore' });
    const client = new Client({ name: 'tsdm-visible-browser-harness', version: '0.2.0' });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    try {
        await client.connect(transport);
        const result = await runParticipatingRead((tool, args) => client.callTool({ name: tool, arguments: args }), tool, input, origin, {
            executable, signal: controller.signal,
            onEvent(event) {
                if (event.kind === 'opened')
                    console.error('Opened the forum verification tab. Waiting for the browser to return.');
                if (event.kind === 'takeover')
                    console.error('Please finish verification in the same visible tab. Press Ctrl-C to cancel.');
            },
        });
        console.log(JSON.stringify(result));
        const recovery = dataSchema.safeParse(result.recovery);
        return result.status === 'ok' && (!recovery.success || recovery.data.status === 'recovered') &&
            result.stop !== 'site-challenge' ? 0 : 1;
    }
    finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
        await client.close();
    }
}
if (import.meta.main) {
    try {
        process.exitCode = await main();
    }
    catch {
        console.error('The participating read harness could not complete its run.');
        process.exitCode = 1;
    }
}
