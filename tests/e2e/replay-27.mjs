import { createSellerFixture } from './seller-forum.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mjs';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { awardPath, createPacketFixture, packetTargets } from './packets-forum.mjs';

const file = 'artifacts/ticket-27.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = async (name) => createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const fixture = createPacketFixture();
const approvals = { H1: ['A', 'B'], H2: ['A'], 'H1-restart': ['A', 'B'] };
const report = { ticket: 27, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await sha('./packets-forum.mjs'), sharedForumSha256: await sha('./forum.mjs'), sellerSha256: await sha('./seller-forum.mjs'),
    reset: { accounts: { A: '101', B: '202' }, approvals, packetTargets, state: fixture.snapshot() } }, cases: [] };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-packets-'));
const harnesses = new Map();
let forum;
let pool;
const row = (operation, actor = 'A', facts = {}) => ({ operation,
  method: ['login-submit', 'daily-submit', 'thread-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const status = (actor = 'A') => row('status', actor, { identity: actor });
const login = (actor = 'A') => [status('guest'), row('login-form', 'guest'), row('login-submit', actor), status(actor)];
const thread = (threadId, packetId, mine = false, gated = false) => row('packet-thread', 'A', { threadId, packetId, mine, gated });
const counts = (trace) => ({ total: trace.length, asB: trace.filter(({ actor }) => actor === 'B').length,
  claims: trace.filter(({ operation }) => ['daily-submit', 'thread-submit', 'award-submit'].includes(operation)).length,
  sellerPayments: trace.filter(({ operation }) => operation === 'seller-payment').length,
  checkIns: trace.filter(({ operation }) => operation === 'check-in-submit').length,
  publicReplies: trace.filter(({ operation }) => operation === 'reply-submit').length,
  unexpected: trace.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length });
const result = (data, isError = false) => ({ outcome: 'tool-result', isError, data });
const data = (status, account, path, extra = {}) => ({ status, account, uid: account === 'A' ? '101' : '202', path, ...extra });
async function launch(name) {
  const harness = await startHarness({ name, directory, pool, certificate: forum.certificate,
    approvals: approvals[name], effectDir: join(directory, 'effects') });
  harnesses.set(name, harness);
  return harness;
}
function claim(harness, input, expected, isError = false, options) {
  return harness.call('claim_red_packet', input, options).then((value) => observeToolResult(value, expected, isError));
}
async function test(id, harness, input, trace, caller, run, faultPoint = null) {
  const start = forum.requests.length;
  let observedResult;
  try { observedResult = await run(); } catch { observedResult = { outcome: 'harness-call-failed' }; }
  const orderedRequests = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), harnessResult: caller };
  const observed = { orderedRequests, counts: counts(orderedRequests), harnessResult: observedResult };
  report.cases.push({ id, harness, input, faultPoint, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
try {
  const seller = createSellerFixture();
  report.fixture.reset.seller = seller.snapshot();
  forum = await startForum(directory, { handleRoute: fixture.handleRoute, async beforeRoute(context) {
    if (await seller.handleRoute(context)) return true;
    const { request, url, record } = context;
    if (request.method === 'POST' && url.searchParams.get('action') === 'reply') record('reply-submit');
    else if (request.method === 'POST' && url.searchParams.get('operation') === 'qiandao') record('check-in-submit');
    else return false;
    return true;
  } });
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  const h1 = await launch('H1');
  const h2 = await launch('H2');
  const daily = { account: 'A', path: 'daily' };
  const dailyClaimed = data('claimed', 'A', 'daily', { day: '20261204', amount: '5', creditType: '天使币' });
  const noDaily = data('unavailable', 'A', 'daily');
  await test('daily-claim-then-queued-harness-sees-no-offer', ['H1', 'H2'], daily,
    [...login(), row('daily-offer', 'A', { available: true }), row('daily-submit', 'A', { day: '20261204', held: true }),
      ...login(), row('daily-offer', 'A', { available: false })], { H1: result(dailyClaimed), H2: result(noDaily, true), contentionObservedBeforeRelease: true }, async () => {
      const gate = fixture.holdDaily();
      const first = claim(h1, daily, dailyClaimed);
      if (await Promise.race([first.then(() => false), gate.arrived.then(() => true)]) === false) return { outcome: 'claim-not-started' };
      const contention = observeCreditContention();
      const second = claim(h2, daily, noDaily, true, contention.options);
      const contentionObservedBeforeRelease = await contention.before(second);
      gate.release();
      return { H1: await first, H2: await second, contentionObservedBeforeRelease };
    }, 'hold A’s first daily submission while starting the competitor');

  const gated = { account: 'A', path: 'thread', threadId: '72' };
  const replyRequired = data('ineligible', 'A', 'thread', { threadId: '72', packetId: '702', reason: 'reply_required' });
  await test('reply-gated-packet-does-not-post', 'H1', gated, [status(), thread('72', '702', false, true)],
    result(replyRequired, true), () => claim(h1, gated, replyRequired, true));
  const target = { account: 'A', path: 'thread', threadId: '71' };
  const observed = data('claim-observed', 'A', 'thread', { threadId: '71', packetId: '701', amount: '3', creditType: '天使币' });
  fixture.dropNextThreadResponse();
  await test('lost-thread-claim-response-observes-original-shares', 'H1', target,
    [status(), thread('71', '701'), row('thread-submit', 'A', { threadId: '71', packetId: '701', dropped: true, prior: false }), thread('71', '701', true)],
    result(observed), () => claim(h1, target, observed), 'forum commits A’s share and drops the response');
  await test('restart-does-not-claim-again', 'H1', {}, [], { outcome: 'connected' }, async () => {
    await h1.close();
    await launch('H1-restart');
    return { outcome: 'connected' };
  });
  const restarted = harnesses.get('H1-restart');
  const prior = data('already-claimed', 'A', 'thread', { threadId: '71', packetId: '701', amount: '3', creditType: '天使币' });
  await test('fresh-thread-inspection-observes-prior-claim', 'H1', target, [...login(), thread('71', '701', true)],
    result(prior), async () => observeToolResult(await restarted.call('inspect_red_packet', target), prior));
  const bTarget = { ...target, account: 'B' };
  const unclaimed = data('available', 'B', 'thread', { threadId: '71', packetId: '701' });
  await test('B-has-its-own-unclaimed-state', 'H1', bTarget, [...login('B'), row('packet-thread', 'B', { threadId: '71', packetId: '701', mine: false, gated: false })],
    result(unclaimed), async () => observeToolResult(await restarted.call('inspect_red_packet', bTarget), unclaimed));
  const award = { account: 'A', path: 'award', threadId: '70', awardURL: `${forum.origin}${awardPath}` };
  const unknown = data('unknown', 'A', 'award', { threadId: '70', pendingEffect: 'award-packet' });
  await test('award-page-arrival-is-not-a-credit-award', 'H1', { account: 'A', path: 'award', threadId: '70', suppliedExactLink: true },
    [status(), row('award-submit', 'A', { threadId: '70', exactLink: true }), row('award-records', 'A', { threadId: '70', actorRecorded: false })],
    result(unknown, true), () => claim(restarted, award, unknown, true));
  const attachment = { account: 'A', threadId: '84', attachmentId: '518', confirm: true };
  const accessible = { status: 'already_accessible', account: 'A', uid: '101', threadId: '84', attachmentId: '518', access: 'verified' };
  const sellerRead = row('seller-thread', 'A', { threadId: '84', unlocked: ['518'] });
  await test('existing-attachment-access-is-verified-during-pending-award', 'H1-restart', attachment, [status(), sellerRead],
    result(accessible), async () => observeToolResult(await restarted.call('buy_seller_attachment', attachment), accessible));
  const locked = { ...attachment, attachmentId: '513' };
  const blocked = { status: 'unknown', account: 'A', uid: '101', threadId: '84', attachmentId: '513', pendingEffect: 'award-packet' };
  await test('pending-award-still-blocks-a-locked-attachment-purchase', 'H1-restart', locked, [status(), sellerRead,
    row('seller-offer', 'A', { threadId: '84', aid: '513', price: 9 })], result(blocked, true),
  async () => observeToolResult(await restarted.call('buy_seller_attachment', locked), blocked, true));
  const otherClaim = { account: 'A', path: 'thread', threadId: '72' };
  const blockedClaim = data('unknown', 'A', 'thread', { threadId: '72', pendingEffect: 'award-packet' });
  await test('pending-award-is-distinct-from-the-requested-claim', 'H2', otherClaim, [status()], result(blockedClaim, true),
    () => claim(h2, otherClaim, blockedClaim, true));
  const differentAward = { ...award, awardURL: `${award.awardURL}&alternate=1` };
  await test('same-thread-different-award-link-does-not-reconcile', 'H2', { account: 'A', path: 'award', threadId: '70', suppliedDifferentLink: true },
    [status()], result(unknown, true), () => claim(h2, differentAward, unknown, true));
  const attemptedAgain = award;
  await test('unknown-award-does-not-dispatch-again', 'H2', { account: 'A', path: 'award', threadId: '70', suppliedExactLink: true },
    [status(), row('award-records', 'A', { threadId: '70', actorRecorded: false })], result(unknown, true),
    () => claim(h2, attemptedAgain, unknown, true));
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.final = fixture.snapshot();
  for (const harness of harnesses.values()) {
    await harness.close();
    if (harness.stderrBytes()) report.unexpectedStderr = true;
  }
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
report.fixture.expectedFinal = { daily: ['A'], thread: ['A/71'], awards: [] };
report.verdict = report.cases.length === 12 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.final, report.fixture.expectedFinal) && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #27 replay ${report.verdict}. Evidence written to ${file}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
