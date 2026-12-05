import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mjs';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { createPaidThreadFixture, targets } from './paid-thread-forum.mjs';

const reportPath = 'artifacts/ticket-28.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const fixture = createPaidThreadFixture();
const approvals = { H1: ['A', 'B'], H2: ['A'] };
const aliasHarness = { name: 'H3', approvals: ['Alternate'], uid: '101' };
const report = { ticket: 28, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./paid-thread-forum.mjs'), sharedForumSha256: await hash('./forum.mjs'),
    harnessSha256: await hash('./harness.mjs'), reset: { accounts: { A: '101', B: '202' }, approvals, signedInSessions: 0,
      savedDefaultCap: null, aliasHarness, targets, ...fixture.snapshot() } }, cases: [] };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-purchase-caps-'));
let forum;
let pool;
const clients = new Map();
let savedDefaultCap = null;
let aliasCaps;
const assess = 'assess_paid_thread_purchase';
const req = (operation, actor, facts = {}) => ({ operation, actor, method: operation === 'login-submit' ? 'POST' : 'GET', ...facts });
const status = (actor) => req('status', actor, { identity: actor });
const signIn = [status('guest'), req('login-form', 'guest'), req('login-submit', 'A'), status('A')];
const thread = (threadId, observedPrice = targets[threadId].price) => {
  const { postId, accessible } = targets[threadId];
  return req('paid-thread', 'A', { threadId, postId, price: observedPrice, access: accessible?.includes('A') ?? false });
};
const offer = (threadId, { price = targets[threadId].price, refused = false } = {}) =>
  req('paid-thread-offer', 'A', { threadId, postId: targets[threadId].postId, price, refused });
const history = (threadId, representation = 'native') => req('payment-history', 'A',
  { threadId, representation, priorBuyer: targets[threadId].prior?.uid ?? null });
const base = (threadId, status, details = {}) => ({ status, account: 'A', uid: '101', threadId, ...details });
const quote = (price, credit = 'tsb') => ({ price, credit });
const cap = (amount, source = 'saved_default') => ({ amount, source });
const counts = (requests) => {
  const count = (operation) => requests.filter((request) => request.operation === operation).length;
  return { total: requests.length, payments: count('payment'), withdrawals: count('withdraw'), transfers: count('transfer'),
    bank: count('bank'), asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: count('unexpected') + count('fixture-error') };
};
const snapshot = () => ({ savedDefaultCap, ...(aliasCaps && { aliasCaps }), ...fixture.snapshot() });
let privateValues = [];

async function setDefault(value, aliasCap) {
  const account = { ...forum.accounts.A, ...(value !== null && { defaultPurchaseCap: value }) };
  const accounts = { ...forum.accounts, A: account };
  if (aliasCap !== undefined) {
    accounts.Alternate = { ...forum.accounts.A, ...(aliasCap !== null && { defaultPurchaseCap: aliasCap }) };
    accounts.Incomplete = { uid: '101', defaultPurchaseCap: 99 };
  }
  const next = await writePrivateJson(join(directory, 'next.json'), { origin: forum.origin, accounts });
  await rename(next, pool);
  savedDefaultCap = value;
  aliasCaps = aliasCap === undefined ? undefined : { A: value, Alternate: aliasCap };
}
async function call(id, harness, input, trace, expectedData, isError = false, tool = assess) {
  const start = forum.requests.length;
  const before = snapshot();
  let caller;
  try {
    const result = await clients.get(harness).call(tool, input);
    if ([...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(result).includes(value))) report.unsafeCallerResult = true;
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
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const [name, grants] of Object.entries(approvals)) {
    clients.set(name, await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: grants }));
  }
  const a = status('A');
  const assessThread = (id, harness, threadId, trace, status, details, oneTimeCap) => call(id, harness,
    { account: 'A', threadId, ...(oneTimeCap !== undefined && { oneTimeCap }) }, trace,
    base(threadId, status, { postId: targets[threadId].postId, ...details }), !['eligible', 'already_accessible'].includes(status));
  const prep = (threadId, auth = [a]) => [...auth, thread(threadId), thread(threadId), offer(threadId)];
  const withWallet = (threadId, spendableTsb, auth) => [...prep(threadId, auth), a, req('wallet', 'A', { tsb: spendableTsb })];
  await assessThread('existing-access-without-either-cap', 'H1', '47', [...signIn, thread('47')], 'already_accessible', {});
  await setDefault(10);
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
  const assessInput = { account: 'A', threadId: '44' };
  const start = forum.requests.length;
  const before = snapshot();
  const tools = (await clients.get('H1').listTools()).tools;
  const expectedToolCheck = { orderedRequests: [], counts: counts([]), state: before, caller: { mutationTools: [] } };
  const observedToolCheck = { orderedRequests: forum.requests.slice(start), counts: counts(forum.requests.slice(start)), state: snapshot(),
    caller: { mutationTools: tools.filter(({ name }) => /(?:set|change|clear).*cap/.test(name)).map(({ name }) => name) } };
  report.cases.push({ id: 'agent-has-no-cap-mutation-tool', harness: 'H1', input: assessInput,
    expected: expectedToolCheck, observed: observedToolCheck,
    verdict: isDeepStrictEqual(expectedToolCheck, observedToolCheck) ? 'pass' : 'fail' });
  await assessThread('higher-one-time-cap-passes-at-equality', 'H1', '44', withWallet('44', 30), 'eligible',
    { quote: quote(12), effectiveCap: cap(12, 'one_time'), spendableTsb: 30 }, 12);
  await assessThread('H2-still-uses-saved-default-after-override', 'H2', '44', prep('44'), 'above_cap', capped);
  await setDefault(13);
  await assessThread('user-change-is-visible-to-existing-harness', 'H1', '44', withWallet('44', 30), 'eligible',
    { quote: quote(12), effectiveCap: cap(13), spendableTsb: 30 });
  await assessThread('lower-one-time-cap-stops-at-13-against-12', 'H2', '45', prep('45'), 'above_cap',
    { quote: quote(13), effectiveCap: cap(12, 'one_time') }, 12);
  await assessThread('other-currency-stops', 'H1', '46', prep('46'), 'unsupported_credit',
    { quote: quote(10, '威望'), effectiveCap: cap(13) });
  await setDefault(null);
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
  await setDefault(10, 13);
  clients.set(aliasHarness.name, await startHarness({ ...aliasHarness, pool, directory, certificate: forum.certificate }));
  const alternate = { account: 'Alternate', threadId: '44' };
  const alternateResult = (status, facts) => ({ ...base('44', status, facts), account: 'Alternate' });
  await call('conflicting-alias-caps-stop-original-alias', 'H1', assessInput, [a, thread('44')], base('44', 'cap_configuration_unavailable'), true);
  await call('conflicting-alias-caps-stop-alternate-alias', 'H3', alternate, [...signIn, thread('44')], alternateResult('cap_configuration_unavailable'), true);
  await setDefault(10, null);
  await call('set-and-missing-alias-caps-also-conflict', 'H3', alternate, [a, thread('44')], alternateResult('cap_configuration_unavailable'), true);
  await setDefault(13, 13);
  const sharedCap = { quote: quote(12), effectiveCap: cap(13), spendableTsb: 30 };
  await assessThread('canonical-cap-after-shared-pool-edit-original', 'H1', '44', withWallet('44', 30), 'eligible', sharedCap);
  await call('canonical-cap-after-shared-pool-edit-alternate', 'H3', alternate, withWallet('44', 30),
    alternateResult('eligible', { postId: targets['44'].postId, ...sharedCap }));
} catch { report.setupFailure = 'fictional replay failed outside a tool call'; }
finally {
  for (const [name, client] of clients) {
    await client.close();
    if (client.stderrBytes()) (report.unexpectedStderr ??= []).push(name);
  }
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
report.verdict = report.cases.length === 22 && !report.setupFailure && !report.unexpectedStderr && !report.unsafeCallerResult &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #28 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
