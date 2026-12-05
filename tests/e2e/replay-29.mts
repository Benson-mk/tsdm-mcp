import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum, type ForumRequest } from './forum.mjs';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { createPaidThreadFixture, targets, type TargetId, isBuyer, type Buyer, type PaymentOutcome } from './paid-thread-forum.mts';
import { createCheckInFixture } from './check-in-forum.mjs';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type Facts = Record<string, unknown>;
type Harness = Awaited<ReturnType<typeof startHarness>>;
type Forum = Awaited<ReturnType<typeof startForum>>;
type Verdict = 'pass' | 'fail';


type Fixture = ReturnType<typeof createPaidThreadFixture>;
type HarnessName = 'H1' | 'H2' | 'restart';
type Attendance = { actor: Buyer; dayStart: number };
type ObservedState = ReturnType<Fixture['snapshot']> & { attendance: Attendance[] };
type Observation = { orderedRequests: ForumRequest[] | null; counts: ReturnType<typeof counts> | null; state: ObservedState; caller: Facts | null };
type Scenario = { walletA?: number; requests: ForumRequest[]; caller: Facts; changes?: Partial<ObservedState>; faultPoint?: string | null };
type ReplayCase = { id: string; input: Record<string, Facts>; faultPoint: string | null; reset: ObservedState & { pendingEffects: number };
  expected: Observation; observed: Observation; failures: string[]; verdict: Verdict };

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const approvals = { H1: ['A', 'B'], H2: ['A'], restart: ['A', 'B'] };
const savedCaps = { A: 10, B: 10 };
const cases: ReplayCase[] = [];
const report = { ticket: 29, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: Object.fromEntries(await Promise.all(['paid-thread-forum.mts', 'check-in-forum.mjs', 'forum.mjs', 'harness.mjs']
    .map(async (file: string) => [file, await hash(file)]))), reset: { accounts: { A: '101', B: '202' }, approvals, savedCaps, targets } }, cases };
const buy = 'buy_paid_thread';
const read = 'assess_paid_thread_purchase';
const req = (operation: string, actor: string, facts: Facts = {}): ForumRequest => ({ operation, method: ['login-submit', 'payment', 'check-in-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const status = (actor: string) => req('status', actor, { identity: actor });
const signIn = (actor: Buyer) => [status('guest'), req('login-form', 'guest'), req('login-submit', actor), status(actor)];
const opening = (actor: Buyer, threadId: TargetId, access = false) => req('paid-thread', actor, { threadId, postId: targets[threadId].postId, price: targets[threadId].price, access });
const offer = (actor: Buyer, threadId: TargetId, { price = targets[threadId].price, refused = false } = {}) => req('paid-thread-offer', actor,
  { threadId, postId: targets[threadId].postId, price, refused });
const payment = (actor: Buyer, threadId: TargetId, outcome: PaymentOutcome = 'acknowledged') => req('payment', actor, { threadId, postId: targets[threadId].postId, outcome, offerNumber: 2, formSessionMatched: true });
const prep = (actor: Buyer, threadId: TargetId, wallet: number, login = signIn(actor)) => [
  ...login, opening(actor, threadId), opening(actor, threadId), offer(actor, threadId), status(actor), req('wallet', actor, { tsb: wallet }), opening(actor, threadId),
];
const counts = (requests: ForumRequest[]) => {
  const count = (operation: string) => requests.filter((request) => request.operation === operation).length;
  return { total: requests.length, payments: count('payment'), withdrawals: count('withdraw'), transfers: count('transfer'),
    bank: count('bank'), checkIns: count('check-in-submit'), asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: count('unexpected') + count('fixture-error') };
};
const data = (status: string, account: Buyer, threadId: TargetId, details?: Facts) => ({ status, account, uid: account === 'A' ? '101' : '202', threadId,
  postId: targets[threadId].postId, ...details });
const evidence = (paymentAcknowledgement: 'confirmed' | 'unknown' | 'not_submitted', verifiedAccess: boolean | null) => ({ paymentAcknowledgement, verifiedAccess, actualDebitTsb: null });
const terms = (price: number, spendableTsb: number, source: 'one_time' | 'saved_default' = 'one_time') => ({ quote: { price, credit: 'tsb' }, effectiveCap: { amount: price, source }, spendableTsb });
const result = (data: Facts, isError = false) => ({ outcome: 'tool-result', isError, data });
const entitlement = (actor: Buyer, threadId: TargetId, debitTsb: number) => ({ actor, threadId, postId: targets[threadId].postId, debitTsb });
const call = async (harness: Harness, tool: string, input: Facts, expected: Facts, isError = false, options?: Parameters<Harness['call']>[2]) =>
  observeToolResult(await harness.call(tool, input, options), expected, isError);

async function scenario(
  id: string, input: Record<string, Facts>, { walletA = 3, requests, caller, changes = {}, faultPoint = null }: Scenario,
  run: (context: { launch: (name: HarnessName) => Promise<Harness>; fixture: Fixture; forum: Forum }) => Promise<Facts>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-paid-thread-'));
  const fixture = createPaidThreadFixture();
  const checkIn = createCheckInFixture();
  fixture.setWallet('A', walletA);
  const reset = { ...fixture.snapshot(), attendance: [], pendingEffects: 0 };
  const expected = { orderedRequests: requests, counts: counts(requests), state: { ...fixture.snapshot(), attendance: [], ...changes }, caller };
  const harnesses = new Map<HarnessName, Harness>();
  const failures: string[] = [];
  let forum: Forum | undefined;
  let observedCaller: Facts | undefined;
  try {
    forum = await startForum(directory, { beforeRoute: fixture.handleRoute, handleRoute: checkIn.handleRoute });
    const accounts = Object.fromEntries(Object.entries(forum.accounts).map(([actor, account]) => [actor, { ...account, defaultPurchaseCap: isBuyer(actor) ? savedCaps[actor] : undefined }]));
    const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts });
    const certificate = forum.certificate;
    const launch = async (name: HarnessName) => {
      const harness = await startHarness({ name, directory, pool, approvals: approvals[name], certificate, effectDir: join(directory, 'effects') });
      harnesses.set(name, harness);
      return harness;
    };
    observedCaller = await run({ launch, fixture, forum });
  } catch { failures.push('fictional replay failed'); }
  finally {
    for (const [name, harness] of harnesses) {
      await harness.close();
      if (harness.stderrBytes()) failures.push(`unexpected stderr from ${name}`);
    }
    await forum?.close();
    await rm(directory, { recursive: true, force: true });
  }
  const observed = { orderedRequests: forum?.requests ?? null, counts: forum ? counts(forum.requests) : null,
    state: { ...fixture.snapshot(), attendance: checkIn.snapshot() }, caller: observedCaller ?? null };
  report.cases.push({ id, input, faultPoint, reset, expected, observed, failures,
    verdict: failures.length === 0 && isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

const twelve = { account: 'A', threadId: '44', oneTimeCap: 12 };
const purchasedA = data('purchased', 'A', '44', { ...terms(12, 30), ...evidence('confirmed', true) });
await scenario('quote-equality-purchases-once-and-verifies-exact-opening', { H1: twelve }, {
  walletA: 30, requests: [...prep('A', '44', 30), offer('A', '44'), payment('A', '44'), opening('A', '44', true)],
  caller: result(purchasedA), changes: { walletTsb: { A: 18, B: 91 }, payments: [entitlement('A', '44', 12)] },
}, async ({ launch }) => call(await launch('H1'), buy, twelve, purchasedA));

const changed = data('changed_offer', 'A', '44', {
  ...terms(12, 30), ...evidence('not_submitted', null), preflightQuote: { price: 13, credit: 'tsb' },
});
await scenario('changed-preflight-offer-stops-before-payment', { H1: twelve }, {
  walletA: 30, requests: [...prep('A', '44', 30).slice(0, -1), { ...opening('A', '44'), price: 13 }, offer('A', '44', { price: 13 })],
  caller: result(changed, true), faultPoint: 'the fresh preflight opening and dialog report 13 after the initial offer reported 12',
}, async ({ launch, fixture }) => {
  fixture.changePreflightPrice(13);
  return call(await launch('H1'), buy, twelve, changed, true);
});

const alreadyA = data('already_accessible', 'A', '44', evidence('not_submitted', true));
const atCapA = [...prep('A', '44', 30), offer('A', '44')];
const afterPurchaseA = { walletTsb: { A: 18, B: 91 }, payments: [entitlement('A', '44', 12)] };
const capAElsewhere = { account: 'A', threadId: '45' };
const above = data('above_cap', 'A', '45', { quote: { price: 13, credit: 'tsb' }, effectiveCap: { amount: 10, source: 'saved_default' }, ...evidence('not_submitted', null) });
const checkpoint = (gate: { arrived: Promise<void> }, call: Promise<unknown>) => Promise.race([gate.arrived.then(() => true), call.then(() => false)]);
await scenario('queued-A-rechecks-access-and-H2-keeps-default-on-different-target', {
  H1: twelve, H2Queued: { account: 'A', threadId: '44' }, H2Other: capAElsewhere,
}, {
  walletA: 30, requests: [...atCapA, payment('A', '44', 'held'), opening('A', '44', true),
    ...signIn('A'), opening('A', '44', true), status('A'), opening('A', '45'), opening('A', '45'), offer('A', '45')],
  caller: { H1: result(purchasedA), H2Queued: result(alreadyA), H2Other: result(above, true), contentionObservedBeforeRelease: true }, changes: afterPurchaseA,
  faultPoint: 'H2 starts its same-account purchase while H1 payment is held before acceptance',
}, async ({ launch, fixture }) => {
  const h1 = await launch('H1');
  const h2 = await launch('H2');
  const gate = fixture.plan('A', 'held', true);
  const first = call(h1, buy, twelve, purchasedA);
  if (!await checkpoint(gate, first)) return first;
  const contention = observeCreditContention();
  const second = call(h2, buy, { account: 'A', threadId: '44' }, alreadyA, false, contention.options);
  const contentionObservedBeforeRelease = await contention.before(second);
  gate.release();
  return { H1: await first, H2Queued: await second, H2Other: await call(h2, buy, capAElsewhere, above, true), contentionObservedBeforeRelease };
});

const shortA = { account: 'A', threadId: '42' };
const sameB = { account: 'B', threadId: '42' };
const shortfall = data('insufficient_funds', 'A', '42', { ...terms(10, 3, 'saved_default'), shortfallTsb: 7, ...evidence('not_submitted', null) });
const purchasedB = data('purchased', 'B', '42', { ...terms(10, 91, 'saved_default'), ...evidence('confirmed', true) });
const openedB = data('already_accessible', 'B', '42');
const remainingShortfall = data('insufficient_funds', 'A', '42', { ...terms(10, 3, 'saved_default'), shortfallTsb: 7 });
const shortfallReads = [opening('A', '42'), opening('A', '42'), offer('A', '42', { refused: true }), status('A'),
  req('payment-history', 'A', { threadId: '42', representation: 'native', priorBuyer: '303' }),
  status('A'), req('wallet', 'A', { tsb: 3 }), opening('A', '42')];
const shortfallTrace = [...signIn('A'), ...shortfallReads];
await scenario('A-shortfall-then-explicit-B-buys-same-opening', { H1Shortfall: shortA, H1AuthorizedBuyer: sameB, H1ReadB: sameB, H1ReadA: shortA }, {
  requests: [...shortfallTrace, ...prep('B', '42', 91), offer('B', '42'), payment('B', '42'), opening('B', '42', true),
    status('B'), opening('B', '42', true), status('A'), ...shortfallReads],
  caller: { H1Shortfall: result(shortfall, true), AStopCounts: counts(shortfallTrace), H1AuthorizedBuyer: result(purchasedB),
    H1ReadB: result(openedB), H1ReadA: result(remainingShortfall, true) },
  changes: { walletTsb: { A: 3, B: 81 }, payments: [entitlement('B', '42', 10)] },
}, async ({ launch, forum }) => {
  const h1 = await launch('H1');
  const H1Shortfall = await call(h1, buy, shortA, shortfall, true);
  const AStopCounts = counts(forum.requests);
  return { H1Shortfall, AStopCounts, H1AuthorizedBuyer: await call(h1, buy, sameB, purchasedB),
    H1ReadB: await call(h1, read, sameB, openedB), H1ReadA: await call(h1, read, shortA, remainingShortfall, true) };
});

const dayStart = 1796342400;
const attendance = (actor: Buyer, checked: boolean) => req('attendance', actor, { dayStart, checked, open: true });
const checkIn = (actor: Buyer) => [...signIn(actor), attendance(actor, false),
  req('check-in-submit', actor, { dayStart, outcome: 'acknowledged', choiceMatches: true }), attendance(actor, true)];
const checked = (account: Buyer, uid: string) => ({ status: 'checked-in', account, uid, attendance: { checkedToday: true, canCheckIn: false, dayStart } });
const checkedA = checked('A', '101');
const checkedB = checked('B', '202');
await scenario('A-purchase-serializes-A-claim-while-B-progresses', { H1Purchase: twelve, H2Claim: { account: 'A' }, H1Independent: { account: 'B' } }, {
  walletA: 30, requests: [...atCapA, payment('A', '44', 'held'), ...checkIn('B'), opening('A', '44', true), ...checkIn('A')],
  caller: { H1Purchase: result(purchasedA), H2Claim: result(checkedA), H1Independent: result(checkedB), contentionObservedBeforeRelease: true, bFinishedBeforeRelease: true },
  changes: { ...afterPurchaseA, attendance: [{ actor: 'B', dayStart }, { actor: 'A', dayStart }] },
  faultPoint: 'A payment is held before acceptance until B check-in returns to H1',
}, async ({ launch, fixture }) => {
  const h1 = await launch('H1');
  const h2 = await launch('H2');
  const gate = fixture.plan('A', 'held', true);
  const purchase = call(h1, buy, twelve, purchasedA);
  if (!await checkpoint(gate, purchase)) return purchase;
  const contention = observeCreditContention();
  const a = call(h2, 'check_in_daily', { account: 'A' }, checkedA, false, contention.options);
  const contentionObservedBeforeRelease = await contention.before(a);
  const b = call(h1, 'check_in_daily', { account: 'B' }, checkedB);
  const first = await Promise.race([b.then(() => 'B'), a.then(() => 'A')]).finally(gate.release);
  return { H1Purchase: await purchase, H2Claim: await a, H1Independent: await b, contentionObservedBeforeRelease, bFinishedBeforeRelease: first === 'B' };
});

const openedA = data('already_accessible', 'A', '44');
for (const visible of [true, false]) {
  const outcome = visible ? 'dropped' : 'dropped-without-access';
  const original = data(visible ? 'access_observed' : 'unknown', 'A', '44', { ...terms(12, 30), ...evidence('unknown', visible) });
  const afterRestart = visible ? alreadyA : data('unknown', 'A', '44', evidence('unknown', false));
  await scenario(visible ? 'lost-payment-response-and-restart-observe-access' : 'lost-payment-response-without-access-retains-marker',
    { H1Original: twelve, H1Restart: {}, H1RestartRequest: twelve, ...(visible && { H1RestartRead: twelve }) }, {
      walletA: 30,
      requests: [...atCapA, payment('A', '44', outcome), opening('A', '44', visible),
        ...signIn('A'), opening('A', '44', visible), ...(visible ? [status('A'), opening('A', '44', true)] : [])],
      caller: { H1Original: result(original, !visible), H1Restart: { connected: true, ...counts([]) },
        H1RestartRequest: result(afterRestart, !visible), ...(visible && { H1RestartRead: result(openedA) }) },
      changes: visible ? afterPurchaseA : {},
      faultPoint: visible ? 'accept payment, debit and unlock, then drop HTTP response' : 'drop HTTP response before access becomes visible',
    }, async ({ launch, fixture, forum }) => {
      const h1 = await launch('H1');
      fixture.plan('A', outcome);
      const H1Original = await call(h1, buy, twelve, original, !visible);
      await h1.close();
      const start = forum.requests.length;
      const restarted = await launch('restart');
      const H1Restart = { connected: true, ...counts(forum.requests.slice(start)) };
      return { H1Original, H1Restart, H1RestartRequest: await call(restarted, buy, twelve, afterRestart, !visible),
        ...(visible && { H1RestartRead: await call(restarted, read, twelve, openedA) }) };
    });
}

const typedUncertain = data('access_observed', 'A', '44', { ...terms(12, 30), ...evidence('unknown', true) });
await scenario('wire-acknowledgement-with-failed-sdk-readback-remains-unknown', { H1: twelve }, {
  walletA: 30, requests: [...atCapA, payment('A', '44', 'acknowledged-with-readback-loss'),
    { ...opening('A', '44', true), responseLost: true }, opening('A', '44', true)],
  caller: result(typedUncertain), changes: afterPurchaseA,
  faultPoint: 'return thread_pay_succeed, lose its SDK readback, then reveal access on the independent read',
}, async ({ launch, fixture }) => {
  fixture.plan('A', 'acknowledged-with-readback-loss');
  return call(await launch('H1'), buy, twelve, typedUncertain);
});

const otherOpening = { account: 'A', threadId: '47' };
const accessDuringPending = data('already_accessible', 'A', '47', evidence('not_submitted', true));
const originalPending = data('unknown', 'A', '44', { ...terms(12, 30), ...evidence('unknown', false) });
const stillPending = data('unknown', 'A', '44', evidence('unknown', false));
await scenario('existing-opening-access-does-not-clear-a-different-pending-payment', { H1Original: twelve, H2: otherOpening, H2Retry: twelve }, {
  walletA: 30, requests: [...atCapA, payment('A', '44', 'dropped-without-access'), opening('A', '44'),
    ...signIn('A'), opening('A', '47', true), status('A'), opening('A', '44')],
  caller: { H1Original: result(originalPending, true), H2: result(accessDuringPending), H2Retry: result(stillPending, true) },
  faultPoint: 'lose the 44 payment response without an unlock, then check existing access to 47',
}, async ({ launch, fixture }) => {
  fixture.plan('A', 'dropped-without-access');
  const H1Original = await call(await launch('H1'), buy, twelve, originalPending, true);
  const second = await launch('H2');
  return { H1Original, H2: await call(second, buy, otherOpening, accessDuringPending),
    H2Retry: await call(second, buy, twelve, stillPending, true) };
});

const verdict = report.cases.length === 9 && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-29.json', `${JSON.stringify({ ...report, verdict }, null, 2)}\n`);
console.log(`Ticket #29 replay ${verdict}. Evidence written to artifacts/ticket-29.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
