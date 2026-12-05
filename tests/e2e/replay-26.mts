import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { startForum, type ForumRequest } from './forum.mts';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createCheckInFixture, seedLegacyAttendance } from './check-in-forum.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type Harness = Awaited<ReturnType<typeof startHarness>>;
type HarnessName = 'H1' | 'H2' | 'H1-restart';
type Actor = 'A' | 'B' | 'guest';
type Account = Exclude<Actor, 'guest'>;
type Facts = Record<string, unknown>;
type Caller = Facts;
type Observation = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof counts>; harnessResult: Caller };
type Case = { id: string; harness: HarnessName | HarnessName[]; input: Facts; faultPoint: string | null;
  expected: Observation; observed: Observation; verdict: 'pass' | 'fail' };

const reportPath = 'artifacts/ticket-26.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (path: string) => createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex');
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-check-in-'));
const effectDir = join(directory, 'effects');
const fixture = createCheckInFixture();
let day = 1796342400;
const approvals = { H1: ['A', 'B'], H2: ['A'], 'H1-restart': ['A', 'B'] };
const cases: Case[] = [];
const initialReport = { ticket: 26, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: Object.fromEntries(await Promise.all(['replay-26.mts', 'check-in-forum.mts', 'forum.mts', 'harness.mts']
    .map(async (name) => [name, await hash(`./${name}`)]))),
    reset: { accounts: { A: '101', B: '202' }, approvals, dayStart: day, attendance: [], pendingEffects: 0 } } };
type Snapshot = ReturnType<typeof fixture.snapshot>;
const report: typeof initialReport & { cases: Case[]; verdict?: string; setupFailure?: string;
  unexpectedStderr?: HarnessName[];
  fixture: { finalAttendance?: Snapshot; expectedAttendance?: Snapshot };
} = { ...initialReport, cases };
const harnesses = new Map<HarnessName, Harness>();
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let pool: string;
const req = (operation: string, actor: Actor, facts: Facts = {}): ForumRequest => ({ operation,
  method: ['login-submit', 'check-in-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const status = (actor: Actor) => req('status', actor, { identity: actor });
const login = (actor: Account) => [status('guest'), req('login-form', 'guest'), req('login-submit', actor), status(actor)];
const read = (actor: Account, checked: boolean, open = true) => req('attendance', actor, { dayStart: day, checked, open });
const post = (actor: Account, outcome = 'acknowledged') => req('check-in-submit', actor, { dayStart: day, outcome, choiceMatches: true });
const counts = (requests: ForumRequest[]) => ({ total: requests.length,
  checkIns: requests.filter(({ operation }) => operation === 'check-in-submit').length,
  asA: requests.filter(({ actor }) => actor === 'A').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  packetSubmissions: requests.filter(({ operation }) => operation === 'packet-submit').length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error', 'check-in-invalid'].includes(operation)).length });
const data = (status: string, account: Account, evidence: Facts = {}) => ({ status, account, uid: account === 'A' ? '101' : '202', ...evidence });
const attendance = (checkedToday: boolean, canCheckIn = !checkedToday) => ({ checkedToday, canCheckIn, dayStart: day });
const result = (data: Facts, isError = false) => ({ outcome: 'tool-result', isError, data });
async function launch(name: HarnessName) {
  if (!forum) throw new Error('Fictional forum has not started');
  const harness = await startHarness({ name, directory, pool, approvals: approvals[name], certificate: forum.certificate, effectDir });
  harnesses.set(name, harness);
  return harness;
}
const send = (harness: Harness, account: Account, expected: Facts, isError?: boolean, options?: RequestOptions) => harness.call('check_in_daily', { account }, options).then((value) => observeToolResult(value, expected, isError));
const inspect = (harness: Harness, account: Account, expected: Facts) => harness.call('read_daily_attendance', { account }).then((value) => observeToolResult(value, expected));
async function check(id: string, harness: HarnessName | HarnessName[], input: Facts, trace: ForumRequest[],
  callerResult: Caller, operate: () => Promise<Caller>, faultPoint: string | null = null) {
  if (!forum) throw new Error('Fictional forum has not started');
  const start = forum.requests.length;
  let harnessResult;
  try { harnessResult = await operate(); } catch { harnessResult = { outcome: 'harness-call-failed' }; }
  const actual = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), harnessResult: callerResult };
  const observed = { orderedRequests: actual, counts: counts(actual), harnessResult };
  report.cases.push({ id, harness, input, faultPoint, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const checkpoint = (gate: { arrived: Promise<void> }, caller: Promise<unknown>) => Promise.race([gate.arrived.then(() => true), caller.then(() => false)]);

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute });
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  const h1 = await launch('H1');
  const h2 = await launch('H2');
  const newly = data('checked-in', 'A', { attendance: attendance(true) });
  const prior = data('already-checked', 'A', { attendance: attendance(true) });
  const newlyB = data('checked-in', 'B', { attendance: attendance(true) });
  const concurrent = { H1: result(newly), H2: result(prior), B: result(newlyB), contentionObservedBeforeRelease: true, bFinishedBeforeAReleased: true };
  await check('two-harnesses-serialize-A-and-allow-B-to-finish', ['H1', 'H2'], { account: 'A', independentAccount: 'B' },
    [...login('A'), read('A', false), post('A', 'held'), ...login('B'), read('B', false), post('B'), read('B', true),
      read('A', true), ...login('A'), read('A', true)], concurrent, async () => {
      const gate = fixture.plan('A', 'held');
      const a1 = send(h1, 'A', newly);
      if (!await checkpoint(gate, a1)) return { outcome: 'no-held-check-in' };
      const contention = observeCreditContention();
      const a2 = send(h2, 'A', prior, false, contention.options);
      const contentionObservedBeforeRelease = await contention.before(a2);
      const b = send(h1, 'B', newlyB);
      const first = await Promise.race([b.then(() => 'B'), a2.then(() => 'H2')]);
      gate.release();
      return { H1: await a1, H2: await a2, B: await b, contentionObservedBeforeRelease, bFinishedBeforeAReleased: first === 'B' };
    }, 'hold the first account A POST at the forum before recording attendance');

  day = fixture.nextDay();
  const lostVisible = data('attendance-observed', 'A', { attendance: attendance(true) });
  fixture.plan('A', 'dropped-after-attendance');
  await check('lost-acknowledgement-with-current-attendance', 'H1', { account: 'A' },
    [status('A'), read('A', false), post('A', 'dropped-after-attendance'), read('A', true)], result(lostVisible),
    () => send(h1, 'A', lostVisible), 'store attendance and drop the submission response');

  day = fixture.nextDay();
  const aborted = { outcome: 'connection-lost', status: 'unknown', receiptReceived: false };
  let remote: ReturnType<typeof fixture.plan> | undefined;
  await check('MCP-dies-while-forum-still-processing', 'H1', { account: 'A' }, [status('A'), read('A', false), post('A', 'crash-before-completion')],
    aborted, async () => {
      const gate = remote = fixture.plan('A', 'crash-before-completion');
      const caller = h1.call('check_in_daily', { account: 'A' }).then(() => ({ outcome: 'unexpected-tool-result' }), () => aborted);
      if (!await checkpoint(gate, caller)) return { outcome: 'no-dispatch' };
      if (h1.pid === null) return { outcome: 'missing-process' };
      process.kill(h1.pid, 'SIGKILL');
      await h1.exited;
      return caller;
    }, 'kill the original MCP after the forum has the POST but before it stores attendance');
  await check('restart-with-zero-automatic-credit-requests', 'H1', {}, [], { outcome: 'connected' }, async () => {
    await launch('H1-restart');
    return { outcome: 'connected' };
  });
  const h1r = harnesses.get('H1-restart');
  if (!h1r) throw new Error('Restarted harness is missing');
  const unknown = data('unknown', 'A', { pendingEffect: 'check-in' });
  await check('pending-remote-effect-blocks-competing-A-submission', 'H2', { account: 'A' }, [status('A'), read('A', false)], result(unknown, true),
    () => send(h2, 'A', unknown, true));
  const absent = data('ok', 'A', { attendance: attendance(false) });
  await check('restart-can-inspect-before-forum-settles', 'H1', { account: 'A' }, [...login('A'), read('A', false)], result(absent),
    () => inspect(h1r, 'A', absent));
  if (remote) remote.release();
  if (remote && report.cases.find(({ id }) => id === 'MCP-dies-while-forum-still-processing')?.verdict === 'pass') await remote.completed;
  const known = data('attendance-observed', 'A', { attendance: attendance(true) });
  await check('reconcile-under-original-account-without-resending', 'H2', { account: 'A' }, [status('A'), read('A', true)], result(known),
    () => send(h2, 'A', known));
  const priorAfter = data('already-checked', 'A', { attendance: attendance(true) });
  await check('subsequent-deliberate-check-finds-prior-attendance', 'H1', { account: 'A' }, [status('A'), read('A', true)], result(priorAfter),
    () => send(h1r, 'A', priorAfter));

  seedLegacyAttendance(effectDir, forum.origin, '101', '{"kind":"check-in","dayStart":1796515200}');
  await check('legacy-attendance-marker-reconciles-without-submitting', 'H1', { account: 'A' }, [status('A'), read('A', true)],
    result(known), () => send(h1r, 'A', known));

  day = fixture.nextDay();
  fixture.setClosed('B');
  const unavailable = data('closed', 'B', { attendance: attendance(false, false) });
  await check('closed-window-stops-before-submission', 'H1', { account: 'B' }, [...login('B'), read('B', false, false)], result(unavailable, true),
    () => send(h1r, 'B', unavailable, true));
  seedLegacyAttendance(effectDir, forum.origin, '202', '{"kind":"check-in","dayStart":"1796601600"}');
  const corrupt = data('coordination_unavailable', 'B');
  await check('malformed-attendance-marker-blocks-dispatch', 'H1', { account: 'B' }, [status('B')],
    result(corrupt, true), () => send(h1r, 'B', corrupt, true));
  fixture.plan('A', 'dropped-without-attendance');
  await check('lost-receipt-without-attendance-remains-unknown', 'H1', { account: 'A' },
    [status('A'), read('A', false), post('A', 'dropped-without-attendance'), read('A', false)], result(unknown, true),
    () => send(h1r, 'A', unknown, true), 'drop HTTP response and provide no affirmative attendance readback');
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.finalAttendance = fixture.snapshot();
  for (const [name, harness] of harnesses) {
    await harness.close();
    if (harness.stderrBytes()) (report.unexpectedStderr ??= []).push(name);
  }
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
report.fixture.expectedAttendance = [{ actor: 'B', dayStart: 1796342400 }, { actor: 'A', dayStart: 1796342400 },
  { actor: 'A', dayStart: 1796428800 }, { actor: 'A', dayStart: 1796515200 }];
report.verdict = report.cases.length === 12 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.finalAttendance, report.fixture.expectedAttendance) && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #26 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
