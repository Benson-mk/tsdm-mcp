import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { startForum, type ForumRequest, type ForumRoute } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createNoticeFixture } from './notices-forum.mts';
import { createReadDiagnosticsFixture, privateFaultValue, type ReadFault } from './read-diagnostics-forum.mts';
import { containsPrivateValue, writeReplayEvidence } from './replay-evidence.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its archive.');
const install = dirname(dirname(await realpath(launcher)));
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const version = async (...path: string[]) => z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(join(install, ...path, 'package.json'), 'utf8'))).version;
const files = ['replay-54.mts', 'forum.mts', 'harness.mts', 'notices-forum.mts', 'read-diagnostics-forum.mts', 'replay-evidence.mts'];
const identity = { checkout: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  mcp: await version(), sdk: await version('node_modules', 'tsdm-sdk'), archiveSha256: await hash(archive),
  fixtures: Object.fromEntries(await Promise.all(files.map(async (file) => [file, await hash(new URL(file, import.meta.url))]))) };

const scan = 'scan_unread_notices';
const initial = { A: ['703', '702', '701'], B: ['801'] };
const regular = { since: 1000 };
const quiet = { ...regular, policy: 'quiet-required' };
const allowFallback = { ...regular, policy: 'quiet-with-fallback' };
const get = (operation: string, facts: Record<string, unknown> = {}): ForumRequest => ({ operation, method: 'GET', actor: 'A', ...facts });
const active = get('status', { identity: 'A' });
const first = (operation: string) => get(operation, { since: 1000, ids: ['703', '702'] });
const second = (operation: string) => get(operation, { before: '1100_702', ids: ['701'] });
const faultLog = (fault: ReadFault, status: number, continuation = false) => get('read-fault',
  { surface: 'quiet-notices', fault, status, ...(continuation && { before: '1100_702' }) });
const view = (route: string, fields: Record<string, unknown> = {}) => ({ status: 'ok', account: 'A', uid: '101', isError: false, route,
  rows: ['703', '702'], forumUnreadCount: 3, window: 'complete', accountCoverage: 'exhausted', stop: 'exhausted', nextSince: 1300, ...fields });
const unavailable = (stop: string, fields: Record<string, unknown> = {}) => view('quiet', {
  status: 'scan_unavailable', isError: true, rows: [], forumUnreadCount: null, window: 'unknown', accountCoverage: 'unproven', stop, nextSince: 1000, ...fields,
});
const partial = (stop: string, fields: Record<string, unknown> = {}) => view('quiet', {
  window: 'partial', accountCoverage: 'unproven', stop, nextSince: 1000, ...fields,
});
const challenge = { requestId: 'a503-LAX', retryAfter: { kind: 'date', at: '2037-10-21T07:28:00.000Z' } };
const throttle = { requestId: 'a429-LAX', retryAfter: { kind: 'delay', seconds: 12 } };
const facts = z.record(z.string(), z.unknown());
const cases: { id: string; expected: unknown; observed: unknown; verdict: 'pass' | 'fail' }[] = [];

function quietRoute(route: ForumRoute) {
  const url = new URL(route.url);
  url.pathname = '/plugin.php';
  url.searchParams.set('id', 'tsdmapp:api');
  return { ...route, url, record: (operation: string, facts?: Record<string, unknown>) =>
    route.record(operation === 'notify' ? 'quiet-notify' : operation, facts) };
}
function counts(requests: ForumRequest[]) {
  const count = (name: string) => requests.filter(({ operation }) => operation === name).length;
  return { quiet: count('quiet-notify') + requests.filter((entry) => entry.surface === 'quiet-notices').length,
    regular: count('notify'), acknowledgements: count('seen') + count('native-notices-open') };
}

type Fault = { name: ReadFault; continuation?: boolean } | { unavailable: '404' | 'action' | 'wrong-viewer'; continuation?: boolean };
async function scenario(id: string, input: Record<string, unknown>, expectedResult: unknown, orderedRequests: ForumRequest[],
  { fault, resume }: { fault?: Fault; resume?: 'healthy' | 'unavailable' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-54-'));
  const notices = createNoticeFixture();
  const diagnostics = createReadDiagnosticsFixture();
  let missing = fault && 'unavailable' in fault ? fault : undefined;
  const forum = await startForum(directory, { async handleRoute(route) {
    if (diagnostics.handleRoute(route)) return true;
    if (route.url.pathname !== '/source/plugin/tsdmapp/poll.php' || route.url.searchParams.get('action') !== 'notify') return notices.handleRoute(route);
    if (missing && Boolean(missing.continuation) === route.url.searchParams.has('before')) {
      const { unavailable } = missing;
      missing = undefined;
      const status = unavailable === '404' ? 404 : 200;
      route.record('quiet-unavailable', { surface: 'quiet-notices', unavailable, status, ...(route.url.searchParams.has('before')
        ? { before: route.url.searchParams.get('before') } : { since: Number(route.url.searchParams.get('since')) }) });
      route.answer(status === 404 ? privateFaultValue : { ok: 0, error: 'action', action: 'notify', uid: unavailable === 'wrong-viewer' ? '202' : route.uid }, status);
      return true;
    }
    return notices.handleRoute(quietRoute(route));
  } });
  let harness: Harness | undefined;
  let outcome: unknown = { status: 'setup_failed' };
  let start = 0;
  const read = async (harness: Harness, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await harness.call(scan, { account: 'A', ...args });
    if (containsPrivateValue(JSON.stringify(answer), [privateFaultValue, ...notices.privateValues])) throw new Error('Unsafe caller result');
    const { rows, ...data } = facts.parse(answer.structuredContent);
    return { ...data, ...(rows !== undefined && { rows: z.array(z.object({ id: z.string(), body: z.array(z.unknown()).min(1) }))
      .parse(rows).map(({ id }) => id) }), isError: answer.isError ?? false };
  };
  try {
    const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
    harness = await startHarness({ name: 'quiet-notices', pool, approvals: ['A', 'B'], directory, certificate: forum.certificate });
    if (facts.parse((await harness.call('recover_sign_in', { account: 'A', method: 'ordinary' })).structuredContent).status !== 'verified') {
      throw new Error('Fictional sign-in failed');
    }
    start = forum.requests.length;
    if (fault && 'name' in fault) diagnostics.failNext('quiet-notices', fault.name, fault);
    const result = await read(harness, input);
    if (resume === 'unavailable') missing = { unavailable: '404' };
    outcome = resume ? { interrupted: result, resumed: await read(harness, { ...input, since: result.nextSince, policy: 'quiet-required' }) } : result;
  } catch { outcome = { status: 'call_failed' }; }
  finally {
    await harness?.close();
    await forum.close();
    await rm(directory, { recursive: true, force: true });
  }
  const expected = { outcome: expectedResult, orderedRequests, counts: counts(orderedRequests), unread: initial, stderr: false };
  const requests = forum.requests.slice(start);
  const observed = { outcome, orderedRequests: requests, counts: counts(requests), unread: notices.snapshot(), stderr: Boolean(harness?.stderrBytes()) };
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

await scenario('default-regular', regular, view('regular'), [active, first('notify'), second('notify')]);
await scenario('explicit-regular', { ...regular, policy: 'regular' }, view('regular'), [active, first('notify'), second('notify')]);
await scenario('quiet-all-pages', quiet, view('quiet'), [active, first('quiet-notify'), second('quiet-notify')]);
await scenario('healthy-quiet-with-fallback-permission-stays-quiet', allowFallback, view('quiet'), [active, first('quiet-notify'), second('quiet-notify')]);
const absent = (unavailable: '404' | 'action' | 'wrong-viewer', continuation = false) => get('quiet-unavailable', {
  surface: 'quiet-notices', unavailable, status: unavailable === '404' ? 404 : 200, ...(continuation ? { before: '1100_702' } : { since: 1000 }),
});
await scenario('strict-quiet-unavailable', quiet, unavailable('quiet-unavailable'), [active, absent('404')], { fault: { unavailable: '404' } });
await scenario('qualified-404-starts-regular-once-with-original-bound', allowFallback, view('regular-fallback'),
  [active, absent('404'), first('notify'), second('notify')], { fault: { unavailable: '404' } });
await scenario('qualified-action-fallback-preserves-accepted-page-budget', { ...allowFallback, maxPages: 1 }, partial('page-limit', { route: 'regular-fallback' }),
  [active, absent('action'), first('notify')], { fault: { unavailable: 'action' } });
await scenario('wrong-viewer-cannot-authorize-fallback', allowFallback, unavailable('session-changed'), [active, absent('wrong-viewer')], { fault: { unavailable: 'wrong-viewer' } });
await scenario('challenge-cannot-authorize-fallback', allowFallback, unavailable('site-challenge', { diagnostics: challenge }),
  [active, faultLog('challenge', 503)], { fault: { name: 'challenge' } });
await scenario('throttle-cannot-authorize-fallback', allowFallback, unavailable('rate-limited', { diagnostics: throttle }),
  [active, faultLog('throttle', 429)], { fault: { name: 'throttle' } });
await scenario('plain-refusal-cannot-authorize-fallback', allowFallback, unavailable('refused', { diagnostics: { requestId: 'a403-LAX' } }),
  [active, faultLog('refusal', 403)], { fault: { name: 'refusal' } });
await scenario('redirect-cannot-authorize-native-opening-or-fallback', allowFallback, unavailable('invalid-response'),
  [active, faultLog('stop-redirect', 302)], { fault: { name: 'stop-redirect' } });
await scenario('unavailable-continuation-retains-quiet-rows-and-bound', allowFallback, partial('invalid-response'),
  [active, first('quiet-notify'), absent('404', true)], { fault: { unavailable: '404', continuation: true } });
await scenario('throttled-continuation-retains-quiet-rows-and-bound', allowFallback, partial('rate-limited', { diagnostics: throttle }),
  [active, first('quiet-notify'), faultLog('throttle', 429, true)], { fault: { name: 'throttle', continuation: true } });
await scenario('quiet-resume-uses-retained-bound-and-original-route', allowFallback,
  { interrupted: partial('site-challenge', { diagnostics: challenge }), resumed: view('quiet') },
  [active, first('quiet-notify'), faultLog('challenge', 503, true), active, first('quiet-notify'), second('quiet-notify')],
  { fault: { name: 'challenge', continuation: true }, resume: 'healthy' });
await scenario('reissued-quiet-challenge-read-stays-quiet-if-route-is-now-unavailable', allowFallback,
  { interrupted: unavailable('site-challenge', { diagnostics: challenge }), resumed: unavailable('quiet-unavailable') },
  [active, faultLog('challenge', 503), active, absent('404')], { fault: { name: 'challenge' }, resume: 'unavailable' });
await scenario('rejected-account-dispatches-no-route', { ...quiet, account: 'C' },
  { status: 'account_not_approved', route: 'none', isError: true }, []);

const mark = 'mark_unread_notices_read';
const markFirst = get('notify', { since: 0, ids: ['703', '702'] });
const markView = (status: string, fields: Record<string, unknown> = {}) => ({ status, account: 'A', uid: '101', isError: status !== 'cleared',
  window: 'complete', accountCoverage: 'exhausted', stop: 'exhausted', forumUnreadCount: 3, nextSince: 1300, ...fields });
type MarkFault = 'missing-proof' | 'stale-session' | 'replacement-session' | 'wrong-session' | 'presence-cookie';
async function markScenario(id: string, input: Record<string, unknown>, expectedMark: unknown, markRequests: ForumRequest[],
  { fault, cleared = false }: { fault?: MarkFault; cleared?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-54-mark-'));
  const notices = createNoticeFixture();
  let injected = false;
  const forum = await startForum(directory, {
    async beforeRoute(route) {
      const query = route.url.searchParams;
      if (route.url.pathname !== '/plugin.php' || query.get('id') !== 'tsdmapp:api') return false;
      if (query.get('action') === 'seen' && route.actor === 'guest') {
        route.record('seen', { effect: 'stale-session-refused' });
        route.answer({ ok: 0 }, 403);
        return true;
      }
      if (!fault || injected || query.get('action') !== 'notify') return false;
      if (fault === 'missing-proof' && query.has('since')) {
        injected = true;
        return notices.handleRoute({ ...route, answer(payload, status) {
          if (typeof payload === 'string') return route.answer(payload, status);
          const { formhash: _, ...safe } = payload;
          route.answer(safe, status);
        } });
      }
      if (fault === 'missing-proof' || !query.has('before')) return false;
      injected = true;
      if (fault === 'stale-session') route.expireSession();
      else if (fault === 'presence-cookie') route.response.setHeader('Set-Cookie', 'fixture_lastact=1300; Path=/; Secure');
      else route.issueSession(fault === 'wrong-session' ? 'B' : 'A');
      return notices.handleRoute(route);
    },
    async handleRoute(route) {
      return notices.handleRoute(route.url.pathname === '/source/plugin/tsdmapp/poll.php' &&
        route.url.searchParams.get('action') === 'notify' ? quietRoute(route) : route);
    },
  });
  let harness: Harness | undefined;
  let outcome: unknown = { status: 'setup_failed' };
  let start = 0;
  try {
    const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
    harness = await startHarness({ name: 'mark-notices', pool, approvals: ['A', 'B'], directory, certificate: forum.certificate });
    if (facts.parse((await harness.call('recover_sign_in', { account: 'A', method: 'ordinary' })).structuredContent).status !== 'verified') {
      throw new Error('Fictional sign-in failed');
    }
    start = forum.requests.length;
    const prior = await harness.call(scan, { account: 'A', ...quiet });
    const priorFacts = facts.parse(prior.structuredContent);
    if (priorFacts.route !== 'quiet' || priorFacts.accountCoverage !== 'exhausted') throw new Error('Prior quiet scan failed');
    const marked = await harness.call(mark, { account: 'A', ...input });
    if (containsPrivateValue(JSON.stringify([prior, marked]), [privateFaultValue, ...notices.privateValues])) throw new Error('Unsafe caller result');
    outcome = { ...facts.parse(marked.structuredContent), isError: marked.isError ?? false };
  } catch { outcome = { status: 'call_failed' }; }
  finally {
    await harness?.close();
    await forum.close();
    await rm(directory, { recursive: true, force: true });
  }
  const orderedRequests = [active, first('quiet-notify'), second('quiet-notify'), ...markRequests];
  const expected = { outcome: expectedMark, orderedRequests, counts: counts(orderedRequests), unread: cleared ? { A: [], B: ['801'] } : initial,
    faultInjected: Boolean(fault), stderr: false };
  const requests = forum.requests.slice(start);
  const observed = { outcome, orderedRequests: requests, counts: counts(requests), unread: notices.snapshot(), faultInjected: injected,
    stderr: Boolean(harness?.stderrBytes()) };
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

await markScenario('quiet-read-does-not-confirm-a-mark', {}, { status: 'confirmation_required', account: 'A', isError: true }, []);
await markScenario('prior-complete-scan-cannot-authorize-a-fresh-incomplete-poll', { confirm: true, maxPages: 1 },
  markView('not-dispatched', { window: 'partial', accountCoverage: 'unproven', stop: 'page-limit', nextSince: 0 }), [active, markFirst]);
const markPoll = [active, markFirst, second('notify')];
await markScenario('prior-scan-cannot-supply-a-missing-fresh-sdk-proof', { confirm: true }, markView('not-dispatched'),
  [...markPoll, active], { fault: 'missing-proof' });
const invalidSession = markView('not-dispatched', { reason: 'session-changed' });
await markScenario('stale-server-session-after-eligible-poll', { confirm: true }, invalidSession,
  [...markPoll, { operation: 'status', method: 'GET', actor: 'guest', identity: 'guest' }], { fault: 'stale-session' });
await markScenario('replaced-session-for-same-uid-after-eligible-poll', { confirm: true }, invalidSession,
  [...markPoll, active], { fault: 'replacement-session' });
await markScenario('different-account-session-after-eligible-poll', { confirm: true }, invalidSession,
  [...markPoll, { operation: 'status', method: 'GET', actor: 'B', identity: 'B' }], { fault: 'wrong-session' });
const clearRequests = [...markPoll, active, { operation: 'seen', method: 'POST' as const, actor: 'A', noticeOnly: true, matchesFirstPage: true, effect: 'cleared' }];
await markScenario('separate-confirmation-uses-fresh-regular-proof-and-clears-only-acting-account', { confirm: true }, markView('cleared'),
  clearRequests, { cleared: true });
await markScenario('ordinary-presence-cookie-refresh-preserves-confirmation', { confirm: true }, markView('cleared'),
  clearRequests, { fault: 'presence-cookie', cleared: true });

const verdict = cases.every((entry) => entry.verdict === 'pass') ? 'pass' : 'fail';
const report = await writeReplayEvidence('artifacts/ticket-54.json', { ticket: 54, identity, verdict, cases }, [privateFaultValue]);
console.log(`Quiet notice polling ${report.verdict}. Evidence written to artifacts/ticket-54.json.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
