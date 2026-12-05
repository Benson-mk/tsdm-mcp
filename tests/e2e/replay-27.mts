import { createSellerFixture } from './seller-forum.mts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { startForum, type ForumRequest } from './forum.mts';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { awardPath, createPacketFixture, packetTargets } from './packets-forum.mts';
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

const file = 'artifacts/ticket-27.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = async (name: string) => createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
const fixture = createPacketFixture();
const approvals = { H1: ['A', 'B'], H2: ['A'], 'H1-restart': ['A', 'B'] };
const cases: Case[] = [];
const initialReport = { ticket: 27, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: Object.fromEntries(await Promise.all(['replay-27.mts', 'packets-forum.mts', 'forum.mts', 'harness.mts', 'seller-forum.mts']
    .map(async (name) => [name, await sha(`./${name}`)]))),
    reset: { accounts: { A: '101', B: '202' }, approvals, packetTargets, state: fixture.snapshot() } } };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-packets-'));
type Snapshot = ReturnType<typeof fixture.snapshot>;
type PacketInput = { account: Account; path: 'daily' | 'thread' | 'award'; threadId?: string; awardURL?: string; password?: string };
const report: typeof initialReport & { cases: Case[]; verdict?: string; setupFailure?: string;
  unexpectedStderr?: boolean;
  fixture: { final?: Snapshot; expectedFinal?: Snapshot;
    reset: { seller?: ReturnType<ReturnType<typeof createSellerFixture>['snapshot']> } };
} = { ...initialReport, cases };
const harnesses = new Map<HarnessName, Harness>();
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let pool: string;
const row = (operation: string, actor: Actor = 'A', facts: Facts = {}): ForumRequest => ({ operation,
  method: ['login-submit', 'daily-submit', 'thread-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const status = (actor: Actor = 'A') => row('status', actor, { identity: actor });
const login = (actor: Account = 'A') => [status('guest'), row('login-form', 'guest'), row('login-submit', actor), status(actor)];
const thread = (threadId: string, packetId: string, mine = false, gated = false) => row('packet-thread', 'A', { threadId, packetId, mine, gated });
const counts = (trace: ForumRequest[]) => ({ total: trace.length, asB: trace.filter(({ actor }) => actor === 'B').length,
  claims: trace.filter(({ operation }) => ['daily-submit', 'thread-submit', 'award-submit'].includes(operation)).length,
  sellerPayments: trace.filter(({ operation }) => operation === 'seller-payment').length,
  checkIns: trace.filter(({ operation }) => operation === 'check-in-submit').length,
  publicReplies: trace.filter(({ operation }) => operation === 'reply-submit').length,
  unexpected: trace.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length });
const result = (data: Facts, isError = false) => ({ outcome: 'tool-result', isError, data });
const data = (status: string, account: Account, path: PacketInput['path'], extra: Facts = {}) => ({ status, account, uid: account === 'A' ? '101' : '202', path, ...extra });
async function launch(name: HarnessName) {
  if (!forum) throw new Error('Fictional forum has not started');
  const harness = await startHarness({ name, directory, pool, certificate: forum.certificate,
    approvals: approvals[name], effectDir: join(directory, 'effects') });
  harnesses.set(name, harness);
  return harness;
}
function claim(harness: Harness, input: PacketInput, expected: Facts, isError = false, options?: RequestOptions) {
  return harness.call('claim_red_packet', input, options).then((value) => observeToolResult(value, expected, isError));
}
async function test(id: string, harness: HarnessName | HarnessName[], input: Facts, trace: ForumRequest[],
  caller: Caller, run: () => Promise<Caller>, faultPoint: string | null = null) {
  if (!forum) throw new Error('Fictional forum has not started');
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
  const daily: PacketInput = { account: 'A', path: 'daily' };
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

  const gated: PacketInput = { account: 'A', path: 'thread', threadId: '72' };
  const replyRequired = data('ineligible', 'A', 'thread', { threadId: '72', packetId: '702', reason: 'reply_required' });
  await test('reply-gated-packet-does-not-post', 'H1', gated, [status(), thread('72', '702', false, true)],
    result(replyRequired, true), () => claim(h1, gated, replyRequired, true));
  const target: PacketInput = { account: 'A', path: 'thread', threadId: '71' };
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
  if (!restarted) throw new Error('Restarted harness is missing');
  const prior = data('already-claimed', 'A', 'thread', { threadId: '71', packetId: '701', amount: '3', creditType: '天使币' });
  await test('fresh-thread-inspection-observes-prior-claim', 'H1', target, [...login(), thread('71', '701', true)],
    result(prior), async () => observeToolResult(await restarted.call('inspect_red_packet', target), prior));
  await test('deliberate-thread-retry-after-restart-does-not-submit', 'H1-restart', target, [status(), thread('71', '701', true)],
    result(prior), () => claim(restarted, target, prior));
  const bTarget: PacketInput = { ...target, account: 'B' };
  const unclaimed = data('available', 'B', 'thread', { threadId: '71', packetId: '701' });
  await test('B-has-its-own-unclaimed-state', 'H1', bTarget, [...login('B'), row('packet-thread', 'B', { threadId: '71', packetId: '701', mine: false, gated: false })],
    result(unclaimed), async () => observeToolResult(await restarted.call('inspect_red_packet', bTarget), unclaimed));
  const award: PacketInput = { account: 'A', path: 'award', threadId: '70', awardURL: `${forum.origin}${awardPath}` };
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
  const otherClaim: PacketInput = { account: 'A', path: 'thread', threadId: '72' };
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
report.verdict = report.cases.length === 13 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.final, report.fixture.expectedFinal) && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #27 replay ${report.verdict}. Evidence written to ${file}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
