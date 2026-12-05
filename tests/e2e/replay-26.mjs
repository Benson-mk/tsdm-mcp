import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createCheckInFixture } from './check-in-forum.mjs';

const reportPath = 'artifacts/ticket-26.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (path) => createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-check-in-'));
const effectDir = join(directory, 'effects');
const fixture = createCheckInFixture();
let day = 1796342400;
const approvals = { H1: ['A', 'B'], H2: ['A'], 'H1-restart': ['A', 'B'] };
const report = { ticket: 26, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./check-in-forum.mjs'), sharedForumSha256: await hash('./forum.mts'),
    reset: { accounts: { A: '101', B: '202' }, approvals, dayStart: day, attendance: [], pendingEffects: 0 } }, cases: [] };
const harnesses = new Map();
let forum;
let pool;
const req = (operation, actor, facts = {}) => ({ operation,
  method: ['login-submit', 'check-in-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const status = (actor) => req('status', actor, { identity: actor });
const login = (actor) => [status('guest'), req('login-form', 'guest'), req('login-submit', actor), status(actor)];
const read = (actor, checked, open = true) => req('attendance', actor, { dayStart: day, checked, open });
const post = (actor, outcome = 'acknowledged') => req('check-in-submit', actor, { dayStart: day, outcome, choiceMatches: true });
const counts = (requests) => ({ total: requests.length,
  checkIns: requests.filter(({ operation }) => operation === 'check-in-submit').length,
  asA: requests.filter(({ actor }) => actor === 'A').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  packetSubmissions: requests.filter(({ operation }) => operation === 'packet-submit').length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error', 'check-in-invalid'].includes(operation)).length });
const data = (status, account, evidence = {}) => ({ status, account, uid: account === 'A' ? '101' : '202', ...evidence });
const attendance = (checkedToday, canCheckIn = !checkedToday) => ({ checkedToday, canCheckIn, dayStart: day });
const result = (data, isError = false) => ({ outcome: 'tool-result', isError, data });
async function launch(name) {
  const harness = await startHarness({ name, directory, pool, approvals: approvals[name], certificate: forum.certificate, effectDir });
  harnesses.set(name, harness);
  return harness;
}
const send = (harness, account, expected, isError, options) => harness.call('check_in_daily', { account }, options).then((value) => observeToolResult(value, expected, isError));
const inspect = (harness, account, expected) => harness.call('read_daily_attendance', { account }).then((value) => observeToolResult(value, expected));
async function check(id, harness, input, trace, callerResult, operate, faultPoint = null) {
  const start = forum.requests.length;
  let harnessResult;
  try { harnessResult = await operate(); } catch { harnessResult = { outcome: 'harness-call-failed' }; }
  const actual = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), harnessResult: callerResult };
  const observed = { orderedRequests: actual, counts: counts(actual), harnessResult };
  report.cases.push({ id, harness, input, faultPoint, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const checkpoint = (gate, caller) => Promise.race([gate.arrived.then(() => true), caller.then(() => false)]);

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
  let remote;
  await check('MCP-dies-while-forum-still-processing', 'H1', { account: 'A' }, [status('A'), read('A', false), post('A', 'crash-before-completion')],
    aborted, async () => {
      remote = fixture.plan('A', 'crash-before-completion');
      const caller = h1.call('check_in_daily', { account: 'A' }).then(() => ({ outcome: 'unexpected-tool-result' }), () => aborted);
      if (!await checkpoint(remote, caller)) return { outcome: 'no-dispatch' };
      process.kill(h1.pid, 'SIGKILL');
      await h1.exited;
      return caller;
    }, 'kill the original MCP after the forum has the POST but before it stores attendance');
  await check('restart-with-zero-automatic-credit-requests', 'H1', {}, [], { outcome: 'connected' }, async () => {
    await launch('H1-restart');
    return { outcome: 'connected' };
  });
  const h1r = harnesses.get('H1-restart');
  const unknown = data('unknown', 'A', { pendingEffect: 'check-in' });
  await check('pending-remote-effect-blocks-competing-A-submission', 'H2', { account: 'A' }, [status('A'), read('A', false)], result(unknown, true),
    () => send(h2, 'A', unknown, true));
  const absent = data('ok', 'A', { attendance: attendance(false) });
  await check('restart-can-inspect-before-forum-settles', 'H1', { account: 'A' }, [...login('A'), read('A', false)], result(absent),
    () => inspect(h1r, 'A', absent));
  if (remote) remote.release();
  if (remote && report.cases.find(({ id }) => id === 'MCP-dies-while-forum-still-processing').verdict === 'pass') await remote.completed;
  const known = data('attendance-observed', 'A', { attendance: attendance(true) });
  await check('reconcile-under-original-account-without-resending', 'H2', { account: 'A' }, [status('A'), read('A', true)], result(known),
    () => send(h2, 'A', known));
  const priorAfter = data('already-checked', 'A', { attendance: attendance(true) });
  await check('subsequent-deliberate-check-finds-prior-attendance', 'H1', { account: 'A' }, [status('A'), read('A', true)], result(priorAfter),
    () => send(h1r, 'A', priorAfter));

  day = fixture.nextDay();
  fixture.setClosed('B');
  const unavailable = data('closed', 'B', { attendance: attendance(false, false) });
  await check('closed-window-stops-before-submission', 'H1', { account: 'B' }, [...login('B'), read('B', false, false)], result(unavailable, true),
    () => send(h1r, 'B', unavailable, true));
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
report.verdict = report.cases.length === 10 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.finalAttendance, report.fixture.expectedAttendance) && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #26 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
