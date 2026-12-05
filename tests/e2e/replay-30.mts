import { lockSchema, sdkSchema } from './qualification-schema.mts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import { startForum } from './forum.mts';
import { observeCreditContention, observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createSellerFixture, offers, threadId, type Buyer, type OfferId } from './seller-forum.mts';

type Harness = Awaited<ReturnType<typeof startHarness>>;
type HarnessName = 'H1' | 'H2' | 'H1-restart';
type Tool = 'buy_seller_attachment' | 'inspect_seller_attachment_access';
type Target = { account: 'A'; threadId: typeof threadId; attachmentId: OfferId };
type PurchaseInput = Target & { confirm: true; oneTimeCap?: number };
type CaseInput = Target | PurchaseInput | { H1: PurchaseInput; H2: PurchaseInput };
type Snapshot = ReturnType<ReturnType<typeof createSellerFixture>['snapshot']>;
type Operation = 'status' | 'login-form' | 'login-submit' | 'seller-thread' | 'seller-offer' | 'seller-wallet' |
  'seller-payment' | 'attachment-delivery' | 'unexpected' | 'fixture-error';
type RequestFacts = {
  identity?: string; threadId?: typeof threadId; unlocked?: OfferId[]; aid?: OfferId; price?: number | null;
  nativeCredit?: string; tsb?: number; exactForm?: boolean; outcome?: string; responseLost?: boolean;
};
const observedRequest = z.looseObject({ operation: z.string(), actor: z.string(), method: z.string(), session: z.string().nullable() });
type ObservedRequest = z.infer<typeof observedRequest>;
type TraceEntry = RequestFacts & { operation: Operation; actor: Buyer | 'guest'; session: string | null; method: 'GET' | 'POST' };
type SellerStatus = 'already_accessible' | 'access_verified' | 'purchased' | 'terms_unavailable' | 'changed_offer' |
  'above_cap' | 'purchase_unknown' | 'insufficient_funds' | 'unknown';
type ReceiptDetails = {
  quote?: ReturnType<typeof quote> | null; previousQuote?: ReturnType<typeof quote>; effectiveCap?: ReturnType<typeof cap>;
  terms?: 'unestablished'; access?: 'verified' | 'not-verified'; acknowledgement?: 'acknowledged' | 'ambiguous' | 'unknown';
  debit?: 'unverified'; spendableTsb?: number; shortfallTsb?: number; pendingEffect?: 'seller-attachment';
};
type SellerResult = Target & ReceiptDetails & { status: SellerStatus; uid: '101' };
type ToolObservation = ReturnType<typeof receipt> | { outcome: 'unexpected-tool-result' | 'harness-call-failed' };
type Caller = ToolObservation | { H1: ToolObservation; H2: ToolObservation; contentionObservedBeforeRelease: boolean } |
  { outcome: 'first-payment-not-observed' | 'replay-step-failed' };
type Observation<Trace> = { orderedRequests: Trace[]; counts: ReturnType<typeof counts>; after: Snapshot; caller: Caller };
type ReplayCase = { id: string; harness: string; input: CaseInput; faultPoint: string | null; before: Snapshot;
  expected: Observation<TraceEntry>; observed: Observation<ObservedRequest>; verdict: 'pass' | 'fail' };

const reportPath = 'artifacts/ticket-30.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (name: string) => createHash('sha256').update(await readFile(new URL(name, import.meta.url))).digest('hex');
const sdk = sdkSchema.parse(JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8')));
const lock = lockSchema.parse(JSON.parse(await readFile('package-lock.json', 'utf8')));
const fixture = createSellerFixture();
const approvals: Record<'H1' | 'H2', Buyer[]> = { H1: ['A', 'B'], H2: ['A'] };
const report = { ticket: 30, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: { 'qualification-schema.mts': await hash('./qualification-schema.mts'),
    'replay-30.mts': await hash('./replay-30.mts'), 'seller-forum.mts': await hash('./seller-forum.mts'),
    'forum.mts': await hash('./forum.mts'), 'harness.mts': await hash('./harness.mts') },
    reset: { accounts: { A: '101', B: '202' }, approvals, defaultA: 10, offers, threadId, ...fixture.snapshot() } } };
const cases: ReplayCase[] = [];
let unexpectedStderr: HarnessName[] | undefined;
let setupFailure: string | undefined;
let unsafeReceipt: true | undefined;
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-seller-'));
const clients = new Map<HarnessName, Harness>();
const effectDir = join(directory, 'effects');
const buy = 'buy_seller_attachment';
const inspect = 'inspect_seller_attachment_access';
const input = (attachmentId: OfferId, oneTimeCap?: number): PurchaseInput => ({ account: 'A', threadId, attachmentId,
  ...(oneTimeCap !== undefined && { oneTimeCap }), confirm: true });
const result = (attachmentId: OfferId, status: SellerStatus, extra: ReceiptDetails = {}): SellerResult => ({ status, account: 'A', uid: '101', threadId, attachmentId, ...extra });
const quote = (price: number): { price: number; credit: 'tsb' } => ({ price, credit: 'tsb' });
const cap = (amount: number, source: 'saved_default' | 'one_time' = 'saved_default') => ({ amount, source });
const req = (operation: Operation, actor: TraceEntry['actor'], session: string | null = null, facts: RequestFacts = {}): TraceEntry => ({ operation, actor, session,
  method: ['login-submit', 'seller-payment'].includes(operation) ? 'POST' : 'GET', ...facts });
const status = (actor: TraceEntry['actor'], session: string | null = null) => req('status', actor, session, { identity: actor });
const auth = (session: string) => [status('guest'), req('login-form', 'guest'), req('login-submit', 'A', session), status('A', session)];
const view = (session: string, unlocked: OfferId[]) => req('seller-thread', 'A', session, { threadId, unlocked });
const offered = (session: string, aid: OfferId, price = offers[aid].price) => req('seller-offer', 'A', session, { threadId, aid, price, ...(offers[aid].credit && { nativeCredit: offers[aid].credit }) });
const wallet = (session: string, tsb: number) => [status('A', session), req('seller-wallet', 'A', session, { tsb })];
const pay = (session: string, aid: OfferId, outcome: 'acknowledged' | 'response-lost' = 'acknowledged') => req('seller-payment', 'A', session, { threadId, aid, exactForm: true, outcome });
const counts = (trace: readonly { operation: string; actor: string }[]) => ({
  total: trace.length,
  payments: trace.filter(({ operation }) => operation === 'seller-payment').length,
  downloadsOrCharges: trace.filter(({ operation }) => operation === 'attachment-delivery').length,
  asB: trace.filter(({ actor }) => actor === 'B').length,
  unexpected: trace.filter(({ operation }) => operation === 'unexpected' || operation === 'fixture-error').length,
});
const receipt = (data: SellerResult, isError = false): { outcome: 'tool-result'; isError: boolean; data: SellerResult } =>
  ({ outcome: 'tool-result', isError, data });
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let pool: string;
let privateValues: string[] = [];

async function launch(name: HarnessName, grants: Buyer[]) {
  if (!forum) throw new Error('Fictional forum has not started');
  clients.set(name, await startHarness({ name, approvals: grants, pool, directory, certificate: forum.certificate, effectDir }));
}
async function close(name: HarnessName) {
  const client = clients.get(name);
  if (!client) return;
  await client.close();
  if (client.stderrBytes()) (unexpectedStderr ??= []).push(name);
  clients.delete(name);
}
async function call(name: HarnessName, tool: Tool, args: Target | PurchaseInput, expected: SellerResult,
  isError = false, options?: RequestOptions): Promise<ToolObservation> {
  try {
    const client = clients.get(name);
    if (!client) return { outcome: 'harness-call-failed' };
    const raw = await client.call(tool, args, options);
    if ([...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(raw).includes(value))) unsafeReceipt = true;
    return observeToolResult(raw, expected, isError).outcome === 'tool-result'
      ? receipt(expected, isError) : { outcome: 'unexpected-tool-result' };
  } catch { return { outcome: 'harness-call-failed' }; }
}
async function check(id: string, harness: HarnessName | 'H1 and H2', input: CaseInput, trace: TraceEntry[],
  expectedCaller: Caller, invoke: () => Promise<Caller>, after?: Snapshot, faultPoint: string | null = null) {
  if (!forum) throw new Error('Fictional forum has not started');
  const start = forum.requests.length;
  const before = fixture.snapshot();
  let caller: Caller;
  try { caller = await invoke(); } catch { caller = { outcome: 'replay-step-failed' }; }
  const requests = z.array(observedRequest).parse(forum.requests.slice(start));
  const expected = { orderedRequests: trace, counts: counts(trace), after: after ?? before, caller: expectedCaller };
  const observed = { orderedRequests: requests, counts: counts(requests), after: fixture.snapshot(), caller };
  cases.push({ id, harness, input, faultPoint, before, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const argumentsForRead = (id: OfferId): Target => ({ account: 'A', threadId, attachmentId: id });

try {
  const runningForum = await startForum(directory, { beforeRoute: fixture.handleRoute, traceSessions: true });
  forum = runningForum;
  privateValues = [forum.origin, directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin,
    accounts: { ...forum.accounts, A: { ...forum.accounts.A, defaultPurchaseCap: 10 } } });
  await launch('H1', approvals.H1);
  await launch('H2', approvals.H2);
  const initial: OfferId[] = ['518'];
  const a1 = status('A', 'session-1');
  const s1 = 'session-1';
  const s2 = 'session-2';
  const access = result('518', 'already_accessible', { access: 'verified' });
  await check('existing-access-skips-payment', 'H1', input('518'), [...auth(s1), view(s1, initial)], receipt(access),
    () => call('H1', buy, input('518'), access));
  async function stopped(id: string, aid: OfferId, expectedStatus: SellerStatus, details: ReceiptDetails, trace: TraceEntry[],
    amount?: number, after?: Snapshot, faultPoint?: string) {
    const expected = result(aid, expectedStatus, details);
    await check(id, 'H1', input(aid, amount), trace, receipt(expected, true),
      () => call('H1', buy, input(aid, amount), expected, true), after, faultPoint);
  }
  for (const [id, aid] of [['unacceptable-currency-stops', '515'], ['missing-terms-stop', '517']] as const) {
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
  const unlocked: OfferId[] = ['511', '518'];
  const paid: Snapshot = { ...fixture.snapshot(), wallets: { A: 18, B: 80 }, access: { A: unlocked, B: [] },
    payments: [{ actor: 'A', threadId, aid: '511', price: 12 }] };
  const firstInput = input('511', 12);
  const secondInput = input('511');
  await check('competing-harnesses-pay-once-after-equal-cap', 'H1 and H2', { H1: firstInput, H2: secondInput }, [
    a1, view(s1, initial), offered(s1, '511'), ...wallet(s1, 30), view(s1, initial), offered(s1, '511'), pay(s1, '511'),
    view(s1, unlocked), ...auth(s2), view(s2, unlocked),
  ], { H1: receipt(first), H2: receipt(second), contentionObservedBeforeRelease: true }, async () => {
    const hold = fixture.holdPayment('511');
    const firstCall = call('H1', buy, firstInput, first);
    let secondCall: Promise<ToolObservation> | undefined;
    try {
      const entered = await Promise.race([hold.entered.then(() => true), firstCall.then(() => false)]);
      if (!entered) return { outcome: 'first-payment-not-observed' };
      const countAtHold = runningForum.requests.length;
      const contention = observeCreditContention();
      secondCall = call('H2', buy, secondInput, second, false, contention.options);
      const contentionObservedBeforeRelease = await contention.before(secondCall) && runningForum.requests.length === countAtHold;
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
  const afterLost: OfferId[] = ['511', '514', '518'];
  const lostState: Snapshot = { ...fixture.snapshot(), wallets: { A: 10, B: 80 }, access: { A: afterLost, B: [] },
    payments: [...paid.payments, { actor: 'A', threadId, aid: '514', price: 8 }] };
  await check('lost-payment-reply-preserves-unknown-acknowledgement', 'H1', input('514'), [
    a1, view(s1, unlocked), offered(s1, '514'), ...wallet(s1, 18), view(s1, unlocked), offered(s1, '514'), pay(s1, '514', 'response-lost'), view(s1, afterLost),
  ], receipt(last, true), () => call('H1', buy, input('514'), last, true), lostState, 'commit the payment and drop its response');
  const reopened = result('514', 'already_accessible', { access: 'verified' });
  await check('restart-does-not-repeat-payment', 'H1-restart', input('514'), [...auth('session-3'), view('session-3', afterLost)],
    receipt(reopened), async () => {
      await close('H1');
      await launch('H1-restart', approvals.H1);
      return call('H1-restart', buy, input('514'), reopened);
    });
  const inspected = result('514', 'access_verified', { access: 'verified' });
  await check('new-session-inspects-original-buyer-access', 'H1-restart', argumentsForRead('514'), [status('A', 'session-3'), view('session-3', afterLost)],
    receipt(inspected), () => call('H1-restart', inspect, argumentsForRead('514'), inspected));
  const shortfall = result('512', 'insufficient_funds', { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 10, shortfallTsb: 2 });
  await check('insufficient-spendable-tsb-stops', 'H1-restart', input('512', 12), [status('A', 'session-3'), view('session-3', afterLost),
    offered('session-3', '512'), ...wallet('session-3', 10)], receipt(shortfall, true),
  () => call('H1-restart', buy, input('512', 12), shortfall, true));
  fixture.losePaymentResponse('516', { interruptReadback: true });
  const pending = result('516', 'purchase_unknown', { quote: quote(10), effectiveCap: cap(10), spendableTsb: 10,
    acknowledgement: 'ambiguous', access: 'not-verified', debit: 'unverified' });
  const finalAccess: OfferId[] = ['511', '514', '516', '518'];
  const finalState: Snapshot = { ...fixture.snapshot(), wallets: { A: 0, B: 80 }, access: { A: finalAccess, B: [] },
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
} catch { setupFailure = 'fictional replay failed outside a tool call'; }
finally {
  for (const [name] of clients) await close(name);
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
const verdict = cases.length === 13 && !setupFailure && !unexpectedStderr && !unsafeReceipt &&
  cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify({ ...report, cases, setupFailure, unexpectedStderr, unsafeReceipt, verdict }, null, 2)}\n`);
console.log(`Ticket #30 replay ${verdict}. Evidence written to ${reportPath}.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
