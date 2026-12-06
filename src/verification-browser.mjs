import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
const protocolMessage = z.object({ id: z.number(), result: z.unknown().optional(),
    error: z.object({ message: z.string() }).optional() });
class DocumentChanging extends Error {
}
const tabResult = z.object({ targetId: z.string() });
const attachResult = z.object({ sessionId: z.string() });
const inspection = z.object({ result: z.object({ value: z.object({ blank: z.boolean(), sameOrigin: z.boolean(),
            returned: z.boolean(), prompt: z.boolean() }) }) });
// Chrome's private pipe carries commands for navigation and inspection only. No cookie, storage,
// network-header, or challenge-response commands cross it.
function launchChrome(executable, profile) {
    const chrome = spawn(executable, ['--remote-debugging-pipe', `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const input = chrome.stdio[3];
    const output = chrome.stdio[4];
    if (!(input instanceof Writable) || !(output instanceof Readable))
        throw new Error('Chrome pipe unavailable');
    let id = 0;
    let buffer = '';
    let closed = false;
    const requests = new Map();
    const exited = Promise.withResolvers();
    function disconnect() {
        closed = true;
        for (const request of requests.values())
            request.reject(new Error('Browser disconnected'));
        requests.clear();
    }
    chrome.once('exit', () => { disconnect(); exited.resolve(); });
    chrome.once('error', () => { disconnect(); exited.resolve(); });
    input.on('error', disconnect);
    output.on('error', disconnect);
    output.setEncoding('utf8');
    output.on('data', (chunk) => {
        buffer += chunk;
        let boundary;
        while ((boundary = buffer.indexOf('\0')) !== -1) {
            const message = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 1);
            try {
                const parsed = protocolMessage.safeParse(JSON.parse(message));
                if (!parsed.success)
                    continue;
                const { id, error, result } = parsed.data;
                const request = requests.get(id);
                requests.delete(id);
                if (error) {
                    const changing = /execution context was destroyed|cannot find context|inspected target navigated/i.test(error.message);
                    request?.reject(changing ? new DocumentChanging() : new Error('Browser command failed'));
                }
                else
                    request?.resolve(result);
            }
            catch {
                disconnect();
            }
        }
    });
    return {
        async command(method, params, remainingMs, signal, sessionId) {
            if (closed || remainingMs <= 0 || signal?.aborted)
                throw new Error('Browser unavailable');
            const requestId = ++id;
            const pending = Promise.withResolvers();
            const cancel = () => pending.reject(new Error('Browser command interrupted'));
            const timeout = setTimeout(cancel, Math.min(remainingMs, 8_000));
            signal?.addEventListener('abort', cancel, { once: true });
            requests.set(requestId, pending);
            try {
                input.write(`${JSON.stringify({ id: requestId, method, params, sessionId })}\0`);
                return await pending.promise;
            }
            finally {
                clearTimeout(timeout);
                requests.delete(requestId);
                signal?.removeEventListener('abort', cancel);
            }
        },
        async close() {
            if (chrome.exitCode !== null || chrome.signalCode !== null || !chrome.pid)
                return;
            chrome.kill('SIGTERM');
            await Promise.race([exited.promise, wait(2_000, undefined, { ref: false })]);
            if (chrome.exitCode === null && chrome.signalCode === null) {
                chrome.kill('SIGKILL');
                await exited.promise;
            }
        },
    };
}
export async function verifyInVisibleBrowser(target, options) {
    const profile = await mkdtemp(join(tmpdir(), 'tsdm-visible-browser-'));
    const deadline = performance.now() + options.budgetMs;
    const remaining = () => deadline - performance.now();
    const browser = launchChrome(options.executable, profile);
    try {
        const command = (method, params, session) => browser.command(method, params, remaining(), options.signal, session);
        const { targetId } = tabResult.parse(await command('Target.createTarget', { url: 'about:blank' }));
        const { sessionId } = attachResult.parse(await command('Target.attachToTarget', { targetId, flatten: true }));
        await command('Target.activateTarget', { targetId });
        await command('Page.navigate', { url: target.href }, sessionId);
        options.onEvent?.({ kind: 'opened', tab: targetId });
        const autoDeadline = performance.now() + (options.autoWaitMs ?? 12_000);
        let takeover = false;
        const expected = new URL(target);
        expected.hash = '';
        // Inspect only top-level booleans. In particular do not carry the browser's actual URL (which may
        // contain temporary challenge parameters), page text, or other browser state out to the harness.
        const expression = `(() => {
      const entry = performance.getEntriesByType('navigation')[0];
      return { blank: location.href === 'about:blank', sameOrigin: location.origin === ${JSON.stringify(target.origin)},
        returned: location.href.split('#')[0] === ${JSON.stringify(expected.href)} &&
          entry?.responseStatus >= 200 && entry.responseStatus < 300 && document.readyState !== 'loading',
        prompt: !!document.querySelector('input[type="checkbox"],iframe[src^="https://challenges.cloudflare.com/"]') };
    })()`;
        while (remaining() > 0 && !options.signal?.aborted) {
            let reply;
            try {
                reply = await command('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
            }
            catch (error) {
                if (!(error instanceof DocumentChanging))
                    throw error;
            }
            const parsed = inspection.safeParse(reply);
            if (parsed.success) {
                const state = parsed.data.result.value;
                if (!state.blank && !state.sameOrigin)
                    return 'different_origin';
                if (state.returned) {
                    options.onEvent?.({ kind: 'returned', tab: targetId });
                    return 'returned';
                }
                if (!takeover && state.sameOrigin && (state.prompt || performance.now() >= autoDeadline)) {
                    takeover = true;
                    await command('Target.activateTarget', { targetId });
                    options.onEvent?.({ kind: 'takeover', tab: targetId, reason: state.prompt ? 'prompt' : 'stalled' });
                }
            }
            await wait(Math.min(200, Math.max(0, remaining())), undefined, { signal: options.signal });
        }
        return options.signal?.aborted ? 'cancelled' : 'unresolved';
    }
    catch {
        return options.signal?.aborted ? 'cancelled' : remaining() <= 0 ? 'unresolved' : 'browser_closed';
    }
    finally {
        await browser.close();
        await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
}
