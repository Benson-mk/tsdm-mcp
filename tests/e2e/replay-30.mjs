import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mjs';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { createSellerFixture, offers, threadId } from './seller-forum.mjs';

const reportPath = 'artifacts/ticket-30.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (name) => createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const fixture = createSellerFixture();
const approvals = { H1: ['A', 'B'], H2: ['A'] };
const report = { ticket: 30, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./seller-forum.mjs'), sharedForumSha256: await hash('./forum.mjs'), harnessSha256: await hash('./harness.mjs'),
    reset: { accounts: { A: '101', B: '202' }, approvals, defaultA: 10, offers, threadId, ...fixture.snapshot() } }, cases: [] };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-seller-'));
const clients = new Map();
const effectDir = join(directory, 'effects');
const buy = 'buy_seller_attachment';
const inspect = 'inspect_seller_attachment_access';
const input = (attachmentId, oneTimeCap) => ({ account: 'A', threadId, attachmentId,
  ...(oneTimeCap !== undefined && { oneTimeCap }), confirm: true });
const result = (attachmentId, status, extra = {}) => ({ status, account: 'A', uid: '101', threadId, attachmentId, ...extra });
const quote = (price) => ({ price, credit: 'tsb' });
const cap = (amount, source = 'saved_default') => ({ amount, source });
const req = (operation, actor, session = null, facts = {}) => ({ operation, actor, session,
  method: ['login-submit', 'seller-payment'].includes(operation) ? 'POST' : 'GET', ...facts });
const status = (actor, session = null) => req('status', actor, session, { identity: actor });
const auth = (session) => [status('guest'), req('login-form', 'guest'), req('login-submit', 'A', session), status('A', session)];
const view = (session, unlocked) => req('seller-thread', 'A', session, { threadId, unlocked });
const offered = (session, aid, price = offers[aid].price) => req('seller-offer', 'A', session, { threadId, aid, price, ...(offers[aid].credit && { nativeCredit: offers[aid].credit }) });
const wallet = (session, tsb) => [status('A', session), req('seller-wallet', 'A', session, { tsb })];
const pay = (session, aid, outcome = 'acknowledged') => req('seller-payment', 'A', session, { threadId, aid, exactForm: true, outcome });
const counts = (trace) => ({ total: trace.length, payments: trace.filter(({ operation }) => operation === 'seller-payment').length,
  downloadsOrCharges: trace.filter(({ operation }) => operation === 'attachment-delivery').length,
  asB: trace.filter(({ actor }) => actor === 'B').length, unexpected: trace.filter(({ operation }) => ['unexpected','fixture-error'].includes(operation)).length });
const receipt = (data, isError = false) => ({ outcome: 'tool-result', isError, data });
let forum;
let pool;
let privateValues = [];

async function launch(name, grants) {
  clients.set(name, await startHarness({ name, approvals: grants, pool, directory, certificate: forum.certificate, effectDir }));
}
async function close(name) {
  const client = clients.get(name);
  if (!client) return;
  await client.close();
  if (client.stderrBytes()) (report.unexpectedStderr ??= []).push(name);
  clients.delete(name);
}
async function call(name, tool, args, expected, isError = false, options) {
  try {
    const raw = await clients.get(name).call(tool, args, options);
    if ([...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(raw).includes(value))) report.unsafeReceipt = true;
    return observeToolResult(raw, expected, isError);
  } catch { return { outcome: 'harness-call-failed' }; }
}
async function check(id, harness, input, trace, expectedCaller, invoke, after, faultPoint = null) {
  const start = forum.requests.length;
  const before = fixture.snapshot();
  let caller;
  try { caller = await invoke(); } catch { caller = { outcome: 'replay-step-failed' }; }
  const requests = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), after: after ?? before, caller: expectedCaller };
  const observed = { orderedRequests: requests, counts: counts(requests), after: fixture.snapshot(), caller };
  report.cases.push({ id, harness, input, faultPoint, before, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const argumentsForRead = (id) => ({ account: 'A', threadId, attachmentId: id });

try {
  forum = await startForum(directory, { beforeRoute: fixture.handleRoute, traceSessions: true });
  privateValues = [forum.origin, directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin,
    accounts: { ...forum.accounts, A: { ...forum.accounts.A, defaultPurchaseCap: 10 } } });
  await launch('H1', approvals.H1);
  await launch('H2', approvals.H2);
  const initial = ['518'];
  const a1 = status('A', 'session-1');
  const s1 = 'session-1';
  const s2 = 'session-2';
  const access = result('518', 'already_accessible', { access: 'verified' });
  await check('existing-access-skips-payment', 'H1', input('518'), [...auth(s1), view(s1, initial)], receipt(access),
    () => call('H1', buy, input('518'), access));
  async function stopped(id, aid, expectedStatus, details, trace, amount, after, faultPoint) {
    const expected = result(aid, expectedStatus, details);
    await check(id, 'H1', input(aid, amount), trace, receipt(expected, true),
      () => call('H1', buy, input(aid, amount), expected, true), after, faultPoint);
  }
  for (const [id, aid] of [['unacceptable-currency-stops', '515'], ['missing-terms-stop', '517']]) {
    await stopped(id, aid, 'terms_unavailable', { quote: null, effectiveCap: cap(10), terms: 'unestablished' },
      [a1, view(s1, initial), offered(s1, aid)]);
  }
  fixture.changeAtPreflight('513', 10);
  const changedState = fixture.snapshot();
  changedState.prices['513'] = 10;
  await stopped('changed-offer-stops-before-payment', '513', 'changed_offer',
    { quote: quote(10), effectiveCap: cap(10), previousQuote: quote(9) },
    [a1, view(s1, initial), offered(s1, '513', 9), ...wallet(s1, 30), view(s1, initial), offered(s1, '513', 10)],
    undefined, changedState, 'seller changes the price on the SDK preflight');

  const first = result('511', 'purchased', { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 30,
    acknowledgement: 'acknowledged', access: 'verified', debit: 'unverified' });
  const second = result('511', 'already_accessible', { access: 'verified' });
  const unlocked = ['511', '518'];
  const paid = { ...fixture.snapshot(), wallets: { A: 18, B: 80 }, access: { A: unlocked, B: [] },
    payments: [{ actor: 'A', threadId, aid: '511', price: 12 }] };
  const firstInput = input('511', 12);
  const secondInput = input('511');
  await check('competing-harnesses-pay-once-after-equal-cap', 'H1 and H2', { H1: firstInput, H2: secondInput }, [
    a1, view(s1, initial), offered(s1, '511'), ...wallet(s1, 30), view(s1, initial), offered(s1, '511'), pay(s1, '511'),
    view(s1, unlocked), ...auth(s2), view(s2, unlocked),
  ], { H1: receipt(first), H2: receipt(second), contentionObservedBeforeRelease: true }, async () => {
    const hold = fixture.holdPayment('511');
    const firstCall = call('H1', buy, firstInput, first);
    let secondCall;
    try {
      const entered = await Promise.race([hold.entered.then(() => true), firstCall.then(() => false)]);
      if (!entered) return { outcome: 'first-payment-not-observed' };
      const countAtHold = forum.requests.length;
      const contention = observeCreditContention();
      secondCall = call('H2', buy, secondInput, second, false, contention.options);
      const contentionObservedBeforeRelease = await contention.before(secondCall) && forum.requests.length === countAtHold;
      hold.release();
      return { H1: await firstCall, H2: await secondCall, contentionObservedBeforeRelease };
    } finally { hold.release(); await firstCall; await secondCall; }
  }, paid, 'hold the first payment before unlock while the second harness requests the same attachment');

  const denied = result('512', 'above_cap', { quote: quote(12), effectiveCap: cap(10) });
  await check('H2-uses-default-on-different-target', 'H2', input('512'), [status('A', s2), view(s2, unlocked), offered(s2, '512')],
    receipt(denied, true), () => call('H2', buy, input('512'), denied, true));

  fixture.losePaymentResponse('514');
  const last = result('514', 'purchase_unknown', { quote: quote(8), effectiveCap: cap(10), spendableTsb: 18,
    acknowledgement: 'ambiguous', access: 'verified', debit: 'unverified' });
  const afterLost = ['511', '514', '518'];
  const lostState = { ...fixture.snapshot(), wallets: { A: 10, B: 80 }, access: { A: afterLost, B: [] },
    payments: [...paid.payments, { actor: 'A', threadId, aid: '514', price: 8 }] };
  await check('lost-payment-reply-preserves-unknown-acknowledgement', 'H1', input('514'), [
    a1, view(s1, unlocked), offered(s1, '514'), ...wallet(s1, 18), view(s1, unlocked), offered(s1, '514'), pay(s1, '514', 'response-lost'), view(s1, afterLost),
  ], receipt(last, true), () => call('H1', buy, input('514'), last, true), lostState, 'commit the payment and drop its response');
  await check('restart-does-not-repeat-payment', 'H1', {}, [], { connected: true }, async () => {
    await close('H1'); await launch('H1-restart', approvals.H1); return { connected: true };
  });
  const inspected = result('514', 'access_verified', { access: 'verified' });
  await check('new-session-inspects-original-buyer-access', 'H1-restart', argumentsForRead('514'), [...auth('session-3'), view('session-3', afterLost)],
    receipt(inspected), () => call('H1-restart', inspect, argumentsForRead('514'), inspected));
  const shortfall = result('512', 'insufficient_funds', { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 10, shortfallTsb: 2 });
  await check('insufficient-spendable-tsb-stops', 'H1-restart', input('512', 12), [status('A', 'session-3'), view('session-3', afterLost),
    offered('session-3', '512'), ...wallet('session-3', 10)], receipt(shortfall, true),
  () => call('H1-restart', buy, input('512', 12), shortfall, true));
  fixture.losePaymentResponse('516', { interruptReadback: true });
  const pending = result('516', 'purchase_unknown', { quote: quote(10), effectiveCap: cap(10), spendableTsb: 10,
    acknowledgement: 'ambiguous', access: 'not-verified', debit: 'unverified' });
  const finalAccess = ['511', '514', '516', '518'];
  const finalState = { ...fixture.snapshot(), wallets: { A: 0, B: 80 }, access: { A: finalAccess, B: [] },
    payments: [...lostState.payments, { actor: 'A', threadId, aid: '516', price: 10 }] };
  const a3 = status('A', 'session-3');
  await check('lost-response-and-readback-leave-exact-purchase-pending', 'H1-restart', input('516'), [
    a3, view('session-3', afterLost), offered('session-3', '516'), ...wallet('session-3', 10), view('session-3', afterLost),
    offered('session-3', '516'), pay('session-3', '516', 'response-lost'), { ...view('session-3', finalAccess), responseLost: true },
  ], receipt(pending, true), () => call('H1-restart', buy, input('516'), pending, true), finalState);
  const wrongTarget = result('513', 'unknown', { pendingEffect: 'seller-attachment' });
  await check('different-attachment-does-not-inherit-pending-purchase-access', 'H2', input('513'), [
    status('A', s2), view(s2, finalAccess), offered(s2, '513', 10),
  ], receipt(wrongTarget, true), () => call('H2', buy, input('513'), wrongTarget, true));
  const exact = result('516', 'access_verified', { access: 'verified', acknowledgement: 'unknown', debit: 'unverified' });
  await check('exact-pending-purchase-access-reconciles-without-paying', 'H2', input('516'), [status('A', s2), view(s2, finalAccess)],
    receipt(exact), () => call('H2', buy, input('516'), exact));
} catch { report.setupFailure = 'fictional replay failed outside a tool call'; }
finally {
  for (const [name] of clients) await close(name);
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
report.verdict = report.cases.length === 13 && !report.setupFailure && !report.unexpectedStderr && !report.unsafeReceipt &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #30 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
