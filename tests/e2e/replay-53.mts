import { execFile, execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { createDiscoveryFixture } from './discovery-forum.mts';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createNoticeFixture } from './notices-forum.mts';
import { writeReplayEvidence } from './replay-evidence.mts';
import type { BrowserEvent } from '../../src/verification-browser.mjs';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const chrome = process.env.TSDM_BROWSER_EXECUTABLE;
const [archive] = process.argv.slice(2);
if (!launcher || !chrome || !archive) throw new Error('Provide the packed archive, installed launcher, and Chromium executable.');
const chromeExecutable = chrome;
const installed = dirname(await realpath(launcher));
const installedCLI = join(dirname(launcher), 'tsdm-mcp-browser');
const execute = promisify(execFile);
const participant: typeof import('../../src/browser-read.mjs') = await import(pathToFileURL(join(installed, 'browser-read.mjs')).href);
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const identity = { harness: 'tsdm-mcp-browser', browser: 'visible Chromium, separate temporary browser profile',
  transport: 'installed stdio with the original Node Fetch and CookieJar', archiveSha256: await hash(archive),
  sdkEntrySha256: await hash(join(installed, '../node_modules/tsdm-sdk/index.js')),
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sources: Object.fromEntries(await Promise.all(['replay-53.mts', 'forum.mts', 'harness.mts', 'discovery-forum.mts', 'notices-forum.mts', 'replay-evidence.mts']
    .map(async name => [name, await hash(new URL(name, import.meta.url))]))),
};
const facts = z.record(z.string(), z.unknown());
const tool = {
  board: { name: 'read_forum_board', input: { url: '/forum.php?mod=forumdisplay&fid=7&page=2' } },
  thread: { name: 'read_forum_thread', input: { url: '/forum.php?mod=viewthread&tid=42&page=2' } },
  notices: { name: 'scan_unread_notices', input: { since: 1000, maxPages: 2 } },
} as const;
const privateCanary = 'fictional-challenge-content-private-canary';
type Surface = keyof typeof tool;
type Mode = 'installed-cli' | 'automatic' | 'prompt' | 'stall' | 'cancel' | 'off-origin' | 'wrong-account' | 'unverified' |
  'notice-continuation' | 'new-session' | 'changed-cookie' | 'second-challenge' | 'wrong-result' | 'retry-fallback' | 'search-write' | 'notice-write';
const manual = process.env.TSDM_TEST_HUMAN_OPERATOR === '1';
const initialUnread = { A: ['703', '702', '701'], B: ['801'] };
const cases: { id: string; expected: unknown; observed: unknown; verdict: 'pass' | 'fail' }[] = [];
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function run(mode: Mode, surface: Surface, expected: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-53-'));
  const discovery = createDiscoveryFixture();
  const notices = createNoticeFixture();
  let originalSession: string | null = null;
  let completed = false;
  let permitOperator = false;
  let operatorStream: ServerResponse | undefined;
  let crossOriginAddress = '';
  let initialTarget: string | null = null;
  const forum = await startForum(directory, { traceSessions: true, async handleRoute(route) {
    const { request, response, url, answer, record, actor, session, uid } = route;
    if (url.pathname === '/favicon.ico') { response.writeHead(204).end(); return true; }
    if (url.pathname === '/fiction-operator' && request.method === 'GET') {
      record('fiction-operator-listener');
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.flushHeaders();
      operatorStream = response;
      if (permitOperator) response.end('data: continue\n\n');
      return true;
    }
    if (url.pathname === '/fiction-completed' && request.method === 'POST' && actor === 'guest') {
      record('fiction-browser-completion');
      completed = true;
      response.writeHead(204).end();
      return true;
    }
    const params = url.searchParams;
    const isBoard = url.pathname === '/forum.php' && params.get('mod') === 'forumdisplay';
    const isThread = url.pathname === '/forum.php' && params.get('mod') === 'viewthread';
    const isNotice = url.pathname === '/plugin.php' && params.get('action') === 'notify';
    const isQuietNotice = url.pathname === '/source/plugin/tsdmapp/poll.php' && params.get('action') === 'notify';
    if (mode === 'search-write' && url.pathname === '/search.php') {
      record('challenged-search-write');
      response.setHeader('CF-Mitigated', 'challenge');
      answer(privateCanary, 403);
      return true;
    }
    if (mode === 'notice-write' && url.pathname === '/plugin.php' && params.get('action') === 'seen') {
      record('challenged-notice-write');
      response.setHeader('CF-Mitigated', 'challenge');
      answer(privateCanary, 403);
      return true;
    }
    if (!(surface === 'board' && isBoard || surface === 'thread' && isThread || surface === 'notices' && (isNotice || isQuietNotice)) ||
        mode === 'notice-write' || mode === 'search-write') return discovery.handleRoute(route) || await notices.handleRoute(route);
    if (mode === 'notice-continuation' && actor === 'A' && !params.has('before')) {
      record('accepted-notice-prefix');
      answer({ ok: 1, uid, time: 1300, notices: [{ id: '703', dateline: 1200, new: 1, text: 'Fictional first row' }],
        has_more: 1, next: '1200_703', counts: { notice: 2 } });
      return true;
    }
    const requestTarget = url.pathname + url.search;
    if (actor === 'guest') {
      record(completed ? 'browser-return' : request.headers.host?.startsWith('localhost:') ? 'browser-cross-origin' : 'browser-challenge',
        { sameTarget: initialTarget === requestTarget });
      if (completed || request.headers.host?.startsWith('localhost:')) {
        answer('<title>Fictional forum</title><p>The check is finished.</p>');
        return true;
      }
      if (mode === 'off-origin') { response.writeHead(302, { Location: crossOriginAddress + requestTarget }).end(); return true; }
      const finish = "async () => { const result = await fetch('/fiction-completed', {method:'POST'}); if (result.ok) location.reload(); }";
      const page = mode === 'stall' ? '' : mode === 'prompt' || mode === 'cancel'
        ? `<label><input id="operator" type="checkbox">Complete the fictional first-party check</label><script>
          const box = document.getElementById('operator'); box.onchange = ${finish};
          ${mode === 'prompt' && !manual ? "const events = new EventSource('/fiction-operator'); events.onmessage = () => {events.close(); box.click();};" : ''}
          </script>` : `<script>setTimeout(${finish}, 350);</script>`;
      response.setHeader('CF-Mitigated', 'challenge');
      response.setHeader('Cache-Control', 'no-store');
      answer(`<title>Fictional verification</title><p>${privateCanary}</p>${page}`, 403);
      return true;
    }
    if (!initialTarget) {
      originalSession = session;
      initialTarget = requestTarget;
      record('initial-read-challenge');
      if (mode === 'changed-cookie') response.setHeader('Set-Cookie', 'fixture-rotation=changed; Path=/; Secure; HttpOnly');
      response.setHeader('CF-Mitigated', 'challenge');
      answer(privateCanary, 403);
      return true;
    }
    record('read-retry', { originalSession: session === originalSession, sameTarget: requestTarget === initialTarget,
      ...(surface === 'notices' && { route: isQuietNotice ? 'quiet' : 'regular' }) });
    if (!completed || mode === 'second-challenge') {
      response.setHeader('CF-Mitigated', 'challenge');
      answer(privateCanary, 403);
      return true;
    }
    if (mode === 'retry-fallback') { answer('Fictional upstream error.', 503); return true; }
    if (mode === 'wrong-result') {
      answer({ ok: 1, uid: Number(uid), type: 'forum', schema: 2, forum: { fid: 8, name: 'Other board' }, page: 2, pages: 2, threads: [] });
      return true;
    }
    if (isNotice || isQuietNotice) {
      const row = mode === 'notice-continuation' ? { id: '702', dateline: 1100 } : { id: '703', dateline: 1200 };
      answer({ ok: 1, uid, time: 1300, notices: [{ ...row, new: 1, text: 'Fictional row' }], has_more: 0, counts: { notice: 1 } });
      return true;
    }
    return discovery.handleRoute(route);
  } });
  crossOriginAddress = forum.origin.replace('127.0.0.1', 'localhost');
  let harness: Harness | undefined;
  let observed: unknown = { status: 'setup_failed' };
  try {
    const cert = new X509Certificate(await readFile(forum.certificate));
    const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    const executable = join(directory, 'fixture-chrome');
    await writeFile(executable, `#!/bin/sh\nexec ${shellQuote(chromeExecutable)} ${shellQuote(`--ignore-certificate-errors-spki-list=${pin}`)} "$@"\n`, { mode: 0o700 });
    const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
    harness = await startHarness({ name: 'browser-handoff', pool, approvals: ['A'], directory, certificate: forum.certificate });
    const client = harness;
    const warm = facts.parse((await client.call('recover_sign_in', { account: 'A', method: 'ordinary' })).structuredContent);
    if (warm.status !== 'verified') throw new Error('Fixture login failed');
    const cursor = forum.requests.length;
    const events: BrowserEvent[] = [];
    const controller = new AbortController();
    let handoffId: string | undefined;
    let probeStart = 0;
    let result: Record<string, unknown>;
    const write = mode === 'search-write' || mode === 'notice-write';
    const quiet = process.env.TSDM_TEST_QUIET_HANDOFF === '1' && surface === 'notices' && !write;
    if (write) {
      result = facts.parse((await client.call(mode === 'search-write' ? 'search_forum' : 'mark_unread_notices_read', mode === 'search-write'
        ? { account: 'A', keyword: 'fixture skies', challengeHandoff: true }
        : { account: 'A', confirm: true, challengeHandoff: true })).structuredContent);
    } else if (mode === 'installed-cli') {
      const { stdout, stderr } = await execute(installedCLI, [tool[surface].name,
        JSON.stringify({ account: 'A', ...tool[surface].input })], { timeout: 15_000,
        env: { ...process.env, TSDM_BROWSER_EXECUTABLE: executable, NODE_EXTRA_CA_CERTS: forum.certificate,
          TSDM_ACCOUNT_POOL: pool, TSDM_HARNESS_APPROVALS: join(directory, 'browser-handoff.json') } });
      if (!stderr.includes('Opened the forum verification tab') || stderr.includes('Please finish verification')) {
        throw new Error('Unexpected installed harness progress');
      }
      result = facts.parse(JSON.parse(stdout));
      probeStart = forum.requests.findLastIndex(r => r.operation === 'browser-return') + 1;
    } else {
      result = await participant.runParticipatingRead(async (name, args) => {
        if (name === 'finish_forum_read_handoff') {
          if (args.outcome === 'returned') {
            if (mode === 'wrong-account') forum.setIdentityFault('B');
            if (mode === 'unverified') forum.setIdentityFault('unverified');
            if (mode === 'new-session') {
              if (!originalSession || !forum.expireSession(originalSession)) throw new Error('Missing fixture session');
              const replacement = facts.parse((await client.call('recover_sign_in', { account: 'A', method: 'ordinary' })).structuredContent);
              if (replacement.status !== 'verified' || replacement.uid !== '101') throw new Error('Fixture replacement login failed');
            }
          }
          probeStart = forum.requests.length;
        }
        const answer = await client.call(name, args);
        const data = facts.parse(answer.structuredContent);
        const pending = z.object({ id: z.uuid() }).safeParse(data.handoff);
        if (pending.success) handoffId = pending.data.id;
        return answer;
      }, tool[surface].name, { account: 'A', ...tool[surface].input, ...(quiet && { policy: 'quiet-required' }) }, forum.origin, {
        executable, signal: controller.signal, autoWaitMs: mode === 'stall' ? 350 : 2_500,
        budgetMs: mode === 'stall' ? 3_800 : manual && mode === 'prompt' ? 130_000 : 9_000,
        onEvent(event) {
          events.push(event);
          if (event.kind === 'takeover' && mode === 'cancel') controller.abort();
          if (event.kind === 'takeover' && mode === 'prompt' && !manual) {
            permitOperator = true;
            operatorStream?.end('data: continue\n\n');
          }
        },
      });
    }
    const atEnd = forum.requests.length;
    const retry = forum.requests.slice(cursor, atEnd).filter(r => r.operation === 'read-retry');
    const primary = forum.requests.slice(cursor, atEnd);
    const repeated = handoffId ? facts.parse((await client.call('finish_forum_read_handoff', { handoffId, outcome: 'returned' })).structuredContent) : null;
    const repeats = forum.requests.length - atEnd;
    const browserNav = primary.filter(r => ['browser-challenge', 'browser-return', 'browser-cross-origin'].includes(r.operation));
    const recover = facts.safeParse(result.recovery).data;
    const target = facts.safeParse(result[surface]).data;
    const noticeIds = z.array(z.object({ id: z.string() })).safeParse(result.rows).data?.map(row => row.id);
    observed = { status: result.status, recovery: recover ?? null, handoffExposed: result.handoff !== undefined,
      sameTab: new Set(events.map(event => event.tab)).size === 1,
      browserEvents: events.map(event => event.kind === 'takeover' ? event.reason : event.kind), browserNavigation: browserNav.length,
      browserCompletions: primary.filter(r => r.operation === 'fiction-browser-completion').length,
      browserUsedOriginalTarget: browserNav.every(r => r.sameTarget === true && r.session === null),
      probes: probeStart ? forum.requests.slice(probeStart, atEnd).filter(r => r.operation === 'status' || r.operation === 'native-identity').length : 0,
      retries: retry.length, originalRead: retry.every(r => r.originalSession === true && r.sameTarget === true &&
        (surface !== 'notices' || r.route === (quiet ? 'quiet' : 'regular'))), repeated: repeated?.status ?? null, repeatRequests: repeats,
      writes: primary.filter(r => ['challenged-search-write', 'challenged-notice-write', 'seen', 'native-notices-open'].includes(r.operation)).length,
      unread: notices.snapshot(), resultData: target?.id ?? noticeIds ?? null,
      ...(mode === 'notice-continuation' && { acceptedPrefixReads: primary.filter(r => r.operation === 'accepted-notice-prefix').length }),
      ...(mode === 'new-session' && { replacement: primary.filter(r => r.operation === 'login-submit').map(r => r.session) }),
      unsafe: JSON.stringify(result).includes(privateCanary),
      requests: primary.map(({ operation, actor, method, session }) => ({ operation, actor, method, session })),
    };
  } catch { observed = { status: 'exercise_failed' }; }
  finally {
    operatorStream?.end();
    await harness?.close();
    await forum.close();
    await rm(directory, { recursive: true, force: true });
  }
  const { requests: _trace, ...comparison } = facts.parse(observed);
  cases.push({ id: `${surface}-${mode}`, expected, observed, verdict: isDeepStrictEqual(expected, comparison) ? 'pass' : 'fail' });
}

const base = { handoffExposed: false, sameTab: true, browserEvents: ['opened', 'returned'], browserNavigation: 2,
  browserCompletions: 1, browserUsedOriginalTarget: true, probes: 1, retries: 1, originalRead: true,
  repeated: 'handoff_unavailable', repeatRequests: 0, writes: 0, unread: initialUnread, resultData: null, unsafe: false };
const good = { status: 'recovered', retried: true };
const blocked = (reason: string, retried = false) => ({ status: 'unresolved', reason, retried });
await run('installed-cli', 'board', { ...base, status: 'ok', recovery: good, resultData: '7',
  sameTab: false, browserEvents: [], repeated: null });
await run('automatic', 'board', { ...base, status: 'ok', recovery: good, resultData: '7' });
await run('prompt', 'thread', { ...base, status: 'ok', recovery: good, browserEvents: ['opened', 'prompt', 'returned'], resultData: '42' });
await run('automatic', 'notices', { ...base, status: 'ok', recovery: good, resultData: ['703'] });
await run('notice-continuation', 'notices', { ...base, status: 'ok', recovery: good, resultData: ['703', '702'], acceptedPrefixReads: 1 });
await run('stall', 'board', { ...base, status: 'site-challenge', recovery: blocked('unresolved'), browserEvents: ['opened', 'stalled'],
  browserNavigation: 1, browserCompletions: 0, probes: 0, retries: 0 });
await run('cancel', 'board', { ...base, status: 'site-challenge', recovery: blocked('cancelled'), browserEvents: ['opened', 'prompt'],
  browserNavigation: 1, browserCompletions: 0, probes: 0, retries: 0 });
await run('off-origin', 'board', { ...base, status: 'site-challenge', recovery: blocked('different_origin'), browserEvents: ['opened'],
  browserCompletions: 0, probes: 0, retries: 0 });
await run('wrong-account', 'board', { ...base, status: 'site-challenge', recovery: blocked('account_mismatch'), retries: 0 });
await run('unverified', 'board', { ...base, status: 'site-challenge', recovery: blocked('identity_unverified'), probes: 2, retries: 0 });
await run('new-session', 'board', { ...base, status: 'site-challenge', recovery: blocked('session_changed'),
  probes: 0, retries: 0, replacement: ['session-2'] });
await run('changed-cookie', 'board', { ...base, status: 'site-challenge', recovery: blocked('session_changed'), probes: 0, retries: 0 });
await run('second-challenge', 'board', { ...base, status: 'site-challenge', recovery: blocked('second_challenge', true) });
await run('wrong-result', 'board', { ...base, status: 'invalid', recovery: blocked('read_unverified', true) });
await run('retry-fallback', 'board', { ...base, status: 'network', recovery: blocked('read_unverified', true) });
const noBrowser = { ...base, sameTab: false, browserEvents: [], browserNavigation: 0, browserCompletions: 0,
  probes: 0, retries: 0, repeated: null, writes: 1, recovery: null };
await run('search-write', 'board', { ...noBrowser, status: 'permission' });
await run('notice-write', 'notices', { ...noBrowser, status: 'unknown-effect' });
const verdict = cases.every(c => c.verdict === 'pass') ? 'pass' : 'fail';
const report = await writeReplayEvidence('artifacts/ticket-53.json', { ticket: 53, verdict, identity, cases,
  operator: manual ? 'manual fixture input enabled' : 'automated fictional operator signal, no human interaction' }, [privateCanary]);
console.log(`Browser handoff ${report.verdict}. Evidence written to artifacts/ticket-53.json.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
