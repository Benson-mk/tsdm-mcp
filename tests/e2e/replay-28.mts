import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum, type ForumRequest } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createPaidThreadFixture, targets, type TargetId } from './paid-thread-forum.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type Facts = Record<string, unknown>;
type Harness = Awaited<ReturnType<typeof startHarness>>;
type Forum = Awaited<ReturnType<typeof startForum>>;
type Verdict = 'pass' | 'fail';


type Snapshot = ReturnType<typeof snapshot>;
type Observation = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof counts>; state: Snapshot; caller: Facts };
type AssessmentInput = { account: 'A' | 'Alternate'; threadId: TargetId; oneTimeCap?: number };
type ReplayCase = { id: string; harness: string; input: AssessmentInput; expected: Observation; observed: Observation; verdict: Verdict };
const flags: { unsafeCallerResult?: boolean; setupFailure?: string; unexpectedStderr?: string[] } = {};

const reportPath = 'artifacts/ticket-28.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const fixture = createPaidThreadFixture();
const approvals = { H1: ['A', 'B'], H2: ['A'] };
const aliasHarness = { name: 'H3', approvals: ['Alternate'], uid: '101' };
const cases: ReplayCase[] = [];
const report = { ticket: 28, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./paid-thread-forum.mts'), sharedForumSha256: await hash('./forum.mts'),
    harnessSha256: await hash('./harness.mts'), reset: { accounts: { A: '101', B: '202' }, approvals, signedInSessions: 0,
      savedDefaultCap: null, aliasHarness, targets, ...fixture.snapshot() } }, cases };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-purchase-caps-'));
let forum: Forum | undefined;
const clients = new Map<string, Harness>();
let savedDefaultCap: number | null = null;
let aliasCaps: { A: number | null; Alternate: number | null } | undefined;
const assess = 'assess_paid_thread_purchase';
const req = (operation: string, actor: string, facts: Facts = {}): ForumRequest => ({ operation, actor, method: operation === 'login-submit' ? 'POST' : 'GET', ...facts });
const status = (actor: string) => req('status', actor, { identity: actor });
const signIn = [status('guest'), req('login-form', 'guest'), req('login-submit', 'A'), status('A')];
const thread = (threadId: TargetId, observedPrice = targets[threadId].price) => {
  const { postId, accessible } = targets[threadId];
  return req('paid-thread', 'A', { threadId, postId, price: observedPrice, access: accessible?.includes('A') ?? false });
};
const offer = (threadId: TargetId, { price = targets[threadId].price, refused = false } = {}) =>
  req('paid-thread-offer', 'A', { threadId, postId: targets[threadId].postId, price, refused });
const history = (threadId: TargetId, representation = 'native') => req('payment-history', 'A',
  { threadId, representation, priorBuyer: targets[threadId].prior?.uid ?? null });
const base = (threadId: TargetId, status: string, details: Facts = {}) => ({ status, account: 'A', uid: '101', threadId, ...details });
const quote = (price: number, credit: string | null = 'tsb') => ({ price, credit });
const cap = (amount: number, source: 'one_time' | 'saved_default' = 'saved_default') => ({ amount, source });
const counts = (requests: ForumRequest[]) => {
  const count = (operation: string) => requests.filter((request) => request.operation === operation).length;
  return { total: requests.length, payments: count('payment'), withdrawals: count('withdraw'), transfers: count('transfer'),
    bank: count('bank'), asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: count('unexpected') + count('fixture-error') };
};
const snapshot = () => ({ savedDefaultCap, ...(aliasCaps && { aliasCaps }), ...fixture.snapshot() });
let privateValues: string[] = [];

async function setDefault(currentForum: Forum, pool: string, value: number | null, aliasCap?: number | null) {
  const account = { ...currentForum.accounts.A, ...(value !== null && { defaultPurchaseCap: value }) };
  const accounts: Record<string, Facts> = { ...currentForum.accounts, A: account };
  if (aliasCap !== undefined) {
    accounts.Alternate = { ...currentForum.accounts.A, ...(aliasCap !== null && { defaultPurchaseCap: aliasCap }) };
    accounts.Incomplete = { uid: '101', defaultPurchaseCap: 99 };
  }
  const next = await writePrivateJson(join(directory, 'next.json'), { origin: currentForum.origin, accounts });
  await rename(next, pool);
  savedDefaultCap = value;
  aliasCaps = aliasCap === undefined ? undefined : { A: value, Alternate: aliasCap };
}
async function call(id: string, harness: string, input: AssessmentInput, trace: ForumRequest[], expectedData: Facts, isError = false) {
  const client = clients.get(harness);
  if (!forum || !client) throw new Error('Replay harness is unavailable.');
  const start = forum.requests.length;
  const before = snapshot();
  let caller;
  try {
    const result = await client.call(assess, input);
    if ([...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(result).includes(value))) flags.unsafeCallerResult = true;
    caller = observeToolResult(result, expectedData, isError);
  } catch { caller = { outcome: 'harness-call-failed' }; }
  const orderedRequests = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), state: before, caller: { outcome: 'tool-result', isError, data: expectedData } };
  const observed = { orderedRequests, counts: counts(orderedRequests), state: snapshot(), caller };
  report.cases.push({ id, harness, input, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

try {
  forum = await startForum(directory, { beforeRoute: fixture.handleRoute });
  privateValues = [forum.origin, directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const [name, grants] of Object.entries(approvals)) {
    clients.set(name, await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: grants }));
  }
  const a = status('A');
  const assessThread = (id: string, harness: string, threadId: TargetId, trace: ForumRequest[], status: string, details: Facts, oneTimeCap?: number) => call(id, harness,
    { account: 'A', threadId, ...(oneTimeCap !== undefined && { oneTimeCap }) }, trace,
    base(threadId, status, { postId: targets[threadId].postId, ...details }), !['eligible', 'already_accessible'].includes(status));
  const prep = (threadId: TargetId, auth = [a]) => [...auth, thread(threadId), thread(threadId), offer(threadId)];
  const withWallet = (threadId: TargetId, spendableTsb: number, auth?: ForumRequest[]) => [...prep(threadId, auth), a, req('wallet', 'A', { tsb: spendableTsb })];
  await assessThread('existing-access-without-either-cap', 'H1', '47', [...signIn, thread('47')], 'already_accessible', {});
  await setDefault(forum, pool, 10);
  const shortfallTrace = [a, thread('42'), thread('42'), offer('42', { refused: true }), a, history('42'), a,
    req('wallet', 'A', { tsb: 3 }), thread('42')];
  await assessThread('exact-paid-thread-shortfall-uses-A-wallet-only', 'H1', '42', shortfallTrace, 'insufficient_funds',
    { quote: quote(10), effectiveCap: cap(10), spendableTsb: 3, shortfallTsb: 7 });
  await assessThread('real-empty-history-leaves-currency-unresolved', 'H1', '43', [a, thread('43'), thread('43'), offer('43', { refused: true }), a, history('43')],
    'unknown_credit', { quote: quote(10, null), effectiveCap: cap(10) });
  fixture.setWallet('A', 30);
  const capped = { quote: quote(12), effectiveCap: cap(10) };
  await assessThread('H1-observes-user-set-default', 'H1', '44', prep('44'), 'above_cap', capped);
  await assessThread('H2-observes-same-default-without-restart', 'H2', '44', prep('44', signIn), 'above_cap', capped);
  const assessInput: AssessmentInput = { account: 'A', threadId: '44' };
  const start = forum.requests.length;
  const before = snapshot();
  const firstHarness = clients.get('H1');
  if (!firstHarness) throw new Error('Replay harness H1 is unavailable.');
  const tools = (await firstHarness.listTools()).tools;
  const expectedToolCheck = { orderedRequests: [], counts: counts([]), state: before, caller: { mutationTools: [] } };
  const observedToolCheck = { orderedRequests: forum.requests.slice(start), counts: counts(forum.requests.slice(start)), state: snapshot(),
    caller: { mutationTools: tools.filter(({ name }) => /(?:set|change|clear).*cap/.test(name)).map(({ name }) => name) } };
  report.cases.push({ id: 'agent-has-no-cap-mutation-tool', harness: 'H1', input: assessInput,
    expected: expectedToolCheck, observed: observedToolCheck,
    verdict: isDeepStrictEqual(expectedToolCheck, observedToolCheck) ? 'pass' : 'fail' });
  await assessThread('higher-one-time-cap-passes-at-equality', 'H1', '44', withWallet('44', 30), 'eligible',
    { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 30 }, 12);
  await assessThread('H2-still-uses-saved-default-after-override', 'H2', '44', prep('44'), 'above_cap', capped);
  await setDefault(forum, pool, 13);
  await assessThread('user-change-is-visible-to-existing-harness', 'H1', '44', withWallet('44', 30), 'eligible',
    { quote: quote(12), effectiveCap: cap(13), spendableTsb: 30 });
  await assessThread('lower-one-time-cap-stops-at-13-against-12', 'H2', '45', prep('45'), 'above_cap',
    { quote: quote(13), effectiveCap: cap(12, 'one_time') }, 12);
  await assessThread('other-currency-stops', 'H1', '46', prep('46'), 'unsupported_credit',
    { quote: quote(10, '威望'), effectiveCap: cap(13) });
  await setDefault(forum, pool, null);
  await assessThread('user-can-clear-default', 'H2', '44', prep('44'), 'cap_required', { quote: quote(12), effectiveCap: null });
  await assessThread('one-time-cap-works-without-default', 'H2', '44', withWallet('44', 30), 'eligible',
    { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 30 }, 12);
  await call('unknown-price-stops-before-offer', 'H1', { account: 'A', threadId: '48', oneTimeCap: 12 }, [a, thread('48')],
    base('48', 'terms_unavailable', { quote: null, effectiveCap: cap(12, 'one_time') }), true);
  await assessThread('one-time-cap-expired-before-another-target', 'H2', '45', prep('45'), 'cap_required',
    { quote: quote(13), effectiveCap: null });
  fixture.changeNextQuote(13);
  await assessThread('changed-price-between-fresh-reads-stops', 'H1', '44',
    [a, thread('44'), thread('44', 13), offer('44', { price: 13 })], 'changed_offer',
    { quote: quote(13), effectiveCap: cap(12, 'one_time') }, 12);
  fixture.setWallet('A', 3);
  fixture.useStructuredHistory();
  await assessThread('structured-history-alone-does-not-qualify-native-currency', 'H1', '49', [
    a, thread('49'), thread('49'), offer('49', { refused: true }), a, history('49', 'structured'),
  ], 'unknown_credit', { quote: quote(10, null), effectiveCap: cap(10, 'one_time') }, 10);
  fixture.setWallet('A', 30);
  await setDefault(forum, pool, 10, 13);
  clients.set(aliasHarness.name, await startHarness({ ...aliasHarness, pool, directory, certificate: forum.certificate }));
  const alternate: AssessmentInput = { account: 'Alternate', threadId: '44' };
  const alternateResult = (status: string, facts?: Facts) => ({ ...base('44', status, facts), account: 'Alternate' });
  await call('conflicting-alias-caps-stop-original-alias', 'H1', assessInput, [a, thread('44')], base('44', 'cap_configuration_unavailable'), true);
  await call('conflicting-alias-caps-stop-alternate-alias', 'H3', alternate, [...signIn, thread('44')], alternateResult('cap_configuration_unavailable'), true);
  await setDefault(forum, pool, 10, null);
  await call('set-and-missing-alias-caps-also-conflict', 'H3', alternate, [a, thread('44')], alternateResult('cap_configuration_unavailable'), true);
  await setDefault(forum, pool, 13, 13);
  const sharedCap = { quote: quote(12), effectiveCap: cap(13), spendableTsb: 30 };
  await assessThread('canonical-cap-after-shared-pool-edit-original', 'H1', '44', withWallet('44', 30), 'eligible', sharedCap);
  await call('canonical-cap-after-shared-pool-edit-alternate', 'H3', alternate, withWallet('44', 30),
    alternateResult('eligible', { postId: targets['44'].postId, ...sharedCap }));
} catch { flags.setupFailure = 'fictional replay failed outside a tool call'; }
finally {
  for (const [name, client] of clients) {
    await client.close();
    if (client.stderrBytes()) (flags.unexpectedStderr ??= []).push(name);
  }
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
const verdict = report.cases.length === 22 && !flags.setupFailure && !flags.unexpectedStderr && !flags.unsafeCallerResult &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify({ ...report, ...flags, verdict }, null, 2)}\n`);
console.log(`Ticket #28 replay ${verdict}. Evidence written to ${reportPath}.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
