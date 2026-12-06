import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createDiscoveryFixture } from './discovery-forum.mts';
import { startForum, type ForumRequest } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createNoticeFixture } from './notices-forum.mts';
import { createReadDiagnosticsFixture, privateFaultValue, type ReadFault, type ReadSurface } from './read-diagnostics-forum.mts';
import { containsPrivateValue, writeReplayEvidence } from './replay-evidence.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its package archive.');
const sdkRoot = join(dirname(dirname(await realpath(launcher))), 'node_modules/tsdm-sdk');
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const fixtures = ['replay-52.mts', 'read-diagnostics-forum.mts', 'forum.mts', 'discovery-forum.mts', 'notices-forum.mts', 'harness.mts', 'replay-evidence.mts'];
const identity = {
  checkout: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  archiveSha256: await hash(archive),
  launcherSha256: await hash(launcher),
  sdk: { version: z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(sdkRoot, 'package.json'), 'utf8'))).version,
    entrySha256: await hash(join(sdkRoot, 'index.js')) },
  fixtures: Object.fromEntries(await Promise.all(fixtures.map(async (name) => [name, await hash(new URL(name, import.meta.url))]))),
};

const facts = z.record(z.string(), z.unknown());
const reads = {
  board: { tool: 'read_forum_board', input: { url: '/forum.php?mod=forumdisplay&fid=7' } },
  thread: { tool: 'read_forum_thread', input: { url: '/forum.php?mod=viewthread&tid=42' } },
  notices: { tool: 'scan_unread_notices', input: { since: 1000 } },
} as const;
const permalink = { url: '/forum.php?mod=redirect&goto=findpost&ptid=42&pid=203' };
const asResult = (status: string, facts: Record<string, unknown> = {}) => ({ status, account: 'A', uid: '101', isError: status !== 'ok', ...facts });
const noticeResult = (stop: string, facts: Record<string, unknown> = {}) => asResult('scan_unavailable', {
  stop, rows: [], window: 'unknown', accountCoverage: 'unproven', nextSince: 1000, ...facts,
});
const retryAfter = { kind: 'delay', seconds: 12 };
const challenge = { requestId: 'a503-LAX', retryAfter: { kind: 'date', at: '2037-10-21T07:28:00.000Z' } };
const refusal = { requestId: 'a403-LAX' };
const throttle = { requestId: 'a429-LAX', retryAfter };
const get = (operation: string, facts: Record<string, unknown> = {}): ForumRequest => ({ operation, method: 'GET', actor: 'A', ...facts });
const active = get('status', { identity: 'A' });
const found = get('find-post', { threadId: '42', postId: '203', redirectThreadId: '42' });
const faultRequest = (surface: ReadSurface, fault: ReadFault, status: number, facts: Record<string, unknown> = {}) =>
  get('read-fault', { surface, fault, status, ...facts });
const notify = get('notify', { since: 1000, ids: ['703', '702'] });
const state = { A: ['703', '702', '701'], B: ['801'] };
const cases: { id: string; tool: string; input: unknown; faultPoint: unknown; expected: unknown; observed: unknown; verdict: 'pass' | 'fail' }[] = [];

function counts(requests: ForumRequest[]) {
  return { total: requests.length, writes: requests.filter(r => r.method !== 'GET').length,
    acknowledgements: requests.filter(r => ['seen', 'native-notices-open'].includes(r.operation)).length };
}

async function run(id: string, surface: keyof typeof reads, expected: unknown, orderedRequests: ForumRequest[],
  fault?: { name: ReadFault; continuation?: boolean }, input: Record<string, unknown> = reads[surface].input) {
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-52-'));
  const discovery = createDiscoveryFixture();
  const notices = createNoticeFixture();
  const diagnostics = createReadDiagnosticsFixture();
  const forum = await startForum(directory, { async handleRoute(route) {
    return diagnostics.handleRoute(route) || discovery.handleRoute(route) || await notices.handleRoute(route);
  } });
  let harness: Harness | undefined;
  let outcome: unknown = { status: 'no_connection' };
  let actualRequests: ForumRequest[] = [];
  const cool = fault?.name === 'throttle' || fault?.name === 'no-retry-time';
  const cooldown = (seconds: number) => ({ status: 'rate_limited', account: 'A', isError: true,
    retryAfterSeconds: seconds, dispatch: 'not_dispatched' });
  let observedCooldown: unknown;
  try {
    const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
    harness = await startHarness({ name: 'diagnostics', pool, approvals: ['A', 'B'], directory, certificate: forum.certificate });
    const signedIn = await harness.call('recover_sign_in', { account: 'A', method: 'ordinary' });
    const signIn = facts.parse(signedIn.structuredContent);
    if (signIn.status !== 'verified' || signIn.uid !== '101') throw new Error('Fixture sign-in failed');
    const start = forum.requests.length;
    if (fault) diagnostics.failNext(surface, fault.name, fault);
    try {
      const answer = await harness.call(reads[surface].tool, { account: 'A', ...input });
      const parsed = facts.safeParse(answer.structuredContent);
      if (!parsed.success || containsPrivateValue(JSON.stringify(answer), [privateFaultValue, ...notices.privateValues])) {
        outcome = { status: 'missing_or_unsafe_result' };
      } else {
        const { data } = parsed;
        const { status, account, uid, diagnostics: details, stop, rows, window, accountCoverage, nextSince } = data;
        const resource = z.object({ id: z.string() }).safeParse(data[surface]);
        outcome = { status, account, uid, isError: answer.isError ?? false,
          ...(details !== undefined && { diagnostics: details }),
          ...(resource.success && { id: resource.data.id }),
          ...(surface === 'notices' && { stop, rows: z.array(z.object({ id: z.string() })).parse(rows).map(row => row.id), window, accountCoverage, nextSince }),
        };
      }
      if (cool) {
        const blocked = await harness.call('read_forum_board', { account: 'A', ...reads.board.input });
        const { status, account, retryAfterSeconds, dispatch } = facts.parse(blocked.structuredContent);
        observedCooldown = { status, account, retryAfterSeconds, dispatch, isError: blocked.isError ?? false };
      }
    } catch { outcome = { status: 'call_failed' }; }
    actualRequests = forum.requests.slice(start);
  } catch { outcome = { status: 'setup_failed' }; }
  finally {
    await harness?.close();
    await forum.close();
    await rm(directory, { recursive: true, force: true });
  }
  const expectedEvidence = { outcome: expected, orderedRequests, counts: counts(orderedRequests), unread: state, unexpectedStderr: false,
    ...(cool && { cooldown: cooldown(fault.name === 'throttle' ? 12 : 30) }) };
  const observed = { outcome, orderedRequests: actualRequests, counts: counts(actualRequests), unread: notices.snapshot(),
    unexpectedStderr: Boolean(harness?.stderrBytes()), ...(cool && { cooldown: observedCooldown }) };
  cases.push({ id, tool: reads[surface].tool, input: { account: 'A', ...input }, faultPoint: fault ?? null,
    expected: expectedEvidence, observed, verdict: isDeepStrictEqual(expectedEvidence, observed) ? 'pass' : 'fail' });
}

for (const surface of ['board', 'thread', 'notices'] as const) {
  const status = (boardOrThread: string, notices: string, diagnostics?: unknown) => {
    const facts = diagnostics ? { diagnostics } : {};
    return surface === 'notices' ? noticeResult(notices, facts) : asResult(boardOrThread, facts);
  };
  await run(`${surface}-challenge`, surface, status('site-challenge', 'site-challenge', challenge),
    [active, faultRequest(surface, 'challenge', 503)], { name: 'challenge' });
  await run(`${surface}-plain-refusal`, surface, status('permission', 'refused', refusal),
    [active, faultRequest(surface, 'refusal', 403)], { name: 'refusal' });
  await run(`${surface}-throttle-and-cooldown`, surface, status('limited', 'rate-limited', throttle),
    [active, faultRequest(surface, 'throttle', 429)], { name: 'throttle' });
}
await run('board-success', 'board', asResult('ok', { id: '7' }), [active, get('board-page', { boardId: '7', page: 1 })]);
await run('direct-thread-success', 'thread', asResult('ok', { id: '42' }), [active, get('thread-page', { threadId: '42', requestedPage: 1, servedPage: 1 })]);
await run('exact-post-success', 'thread', asResult('ok', { id: '42' }), [active, found, get('thread-page', { threadId: '42', requestedPage: 2, servedPage: 2 })], undefined, permalink);
await run('notices-success', 'notices', asResult('ok', { stop: 'exhausted', rows: ['703', '702'], window: 'complete',
  accountCoverage: 'exhausted', nextSince: 1300 }), [active, notify, get('notify', { before: '1100_702', ids: ['701'] })]);
await run('exact-post-landing-refusal', 'thread', asResult('permission', { diagnostics: { requestId: 'c403-LAX' } }),
  [active, found, faultRequest('thread', 'refuse-after-redirect', 403)], { name: 'refuse-after-redirect' }, permalink);
await run('board-unfollowed-redirect', 'board', asResult('document-navigation'),
  [active, faultRequest('board', 'stop-redirect', 302)], { name: 'stop-redirect' });
await run('notice-unfollowed-redirect', 'notices', noticeResult('invalid-response'),
  [active, faultRequest('notices', 'stop-redirect', 302)], { name: 'stop-redirect' });
await run('repeated-challenge-marker-is-ambiguous', 'board', asResult('permission', { diagnostics: { requestId: 'b403-LAX' } }),
  [active, faultRequest('board', 'ambiguous', 403)], { name: 'ambiguous' });
await run('discard-malformed-request-id-and-repeated-retry', 'thread', asResult('site-challenge'),
  [active, faultRequest('thread', 'malformed', 403)], { name: 'malformed' });
await run('notice-throttle-without-retry-guidance', 'notices', noticeResult('rate-limited', { diagnostics: { requestId: 'b429-LAX' } }),
  [active, faultRequest('notices', 'no-retry-time', 429)], { name: 'no-retry-time' });
await run('qualified-notice-busy', 'notices', noticeResult('rate-limited', { diagnostics: { requestId: 'a200-LAX', retryAfter: { kind: 'delay', seconds: 15 } } }),
  [active, faultRequest('notices', 'busy-notice', 200)], { name: 'busy-notice' });
await run('wrong-notice-busy-action-has-no-diagnostics', 'notices', noticeResult('invalid-response'),
  [active, faultRequest('notices', 'wrong-busy-action', 200)], { name: 'wrong-busy-action' });
await run('notice-continuation-challenge-preserves-accepted-rows-and-bound', 'notices', asResult('ok', {
  stop: 'site-challenge', rows: ['703', '702'], window: 'partial', accountCoverage: 'unproven', nextSince: 1000, diagnostics: challenge,
}), [active, notify, faultRequest('notices', 'challenge', 503, { before: '1100_702' })], { name: 'challenge', continuation: true });

const verdict = cases.every(c => c.verdict === 'pass') ? 'pass' : 'fail';
const report = await writeReplayEvidence('artifacts/ticket-52.json', { ticket: 52, verdict, identity, cases }, [privateFaultValue]);
console.log(`Read diagnostics ${report.verdict}. Evidence written to artifacts/ticket-52.json.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
