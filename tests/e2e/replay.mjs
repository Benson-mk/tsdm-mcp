import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { balances, startForum } from './forum.mjs';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mjs';

const reportPath = 'artifacts/ticket-17.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const report = {
  ticket: 17,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: sha256(await readFile(new URL('./forum.mjs', import.meta.url))),
    reset: { accounts: balances, approvals: { H1: ['A'], H2: [] }, signedInSessions: 0 } },
  cases: [],
};

const request = (operation, actor, identity) => ({
  operation, method: operation === 'login-submit' ? 'POST' : 'GET', actor,
  ...(identity && { identity }),
});
const counts = (requests) => ({
  total: requests.length,
  balance: requests.filter(({ operation }) => operation === 'balance').length,
  bank: requests.filter(({ operation }) => operation === 'bank').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  loginSubmissions: requests.filter(({ operation }) => operation === 'login-submit').length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
});
const balance = { status: 'ok', account: 'A', uid: '101', amount: 3, creditType: 'tsb', creditName: '天使币' };
const data = (value, isError = false) => ({ outcome: 'tool-result', isError, data: value });
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-e2e-'));
let forum;
const harnesses = new Map();

async function runCase(id, harness, input, expectedRequests, expectedResult, invoke, faultPoint = null) {
  const start = forum.requests.length;
  let result;
  try {
    result = await invoke();
  } catch {
    result = { outcome: 'harness-call-failed' };
  }
  const orderedRequests = forum.requests.slice(start);
  const expected = { orderedRequests: expectedRequests, counts: counts(expectedRequests), harnessResult: expectedResult };
  const observed = { orderedRequests, counts: counts(orderedRequests), harnessResult: result };
  report.cases.push({ id, harness, input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

try {
  forum = await startForum(directory);
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  async function launch(name) {
    const start = forum.requests.length;
    try {
      harnesses.set(name, await startHarness({ name, pool, directory, certificate: forum.certificate,
        approvals: report.fixture.reset.approvals[name] }));
    } catch {
      // Child diagnostics may include private values. Report only the failed handshake.
    }
    const orderedRequests = forum.requests.slice(start);
    const connected = harnesses.has(name);
    report.cases.push({ id: `stdio-startup-${name}`, harness: name, input: { approvedAccounts: report.fixture.reset.approvals[name] },
      faultPoint: null,
      expected: { connected: true, orderedRequests: [], counts: counts([]) },
      observed: { connected, orderedRequests, counts: counts(orderedRequests) },
      verdict: connected && orderedRequests.length === 0 ? 'pass' : 'fail' });
  }
  const call = (harness, tool, args, expected, isError = false) => async () => {
    const client = harnesses.get(harness);
    if (!client) return { outcome: 'no-stdio-connection' };
    return observeToolResult(await client.call(tool, args), expected, isError);
  };
  const read = (harness, selection, expected, isError = false) =>
    call(harness, 'read_spendable_balance', selection, expected, isError);
  await launch('H1');
  await runCase('discover-tools', 'H1', {}, [], { outcome: 'required-tools-listed' }, async () => {
    const client = harnesses.get('H1');
    if (!client) return { outcome: 'no-stdio-connection' };
    const { tools } = await client.listTools();
    return { outcome: ['list_approved_accounts', 'read_spendable_balance'].every((name) =>
      tools.some((tool) => tool.name === name)) ? 'required-tools-listed' : 'required-tools-missing' };
  });
  const approved = { accounts: [{ account: 'A', uid: '101' }] };
  await runCase('approved-accounts-only', 'H1', {}, [], data(approved), call('H1', 'list_approved_accounts', {}, approved));
  await runCase('first-spendable-balance', 'H1', { account: 'A' }, [
    request('status', 'guest', 'guest'), request('login-form', 'guest'), request('login-submit', 'A'),
    request('status', 'A', 'A'), request('status', 'A', 'A'), request('balance', 'A'),
  ], data(balance), read('H1', { account: 'A' }, balance));
  await runCase('fresh-identity-on-reused-session', 'H1', { account: 'A' }, [
    request('status', 'A', 'A'), request('status', 'A', 'A'), request('balance', 'A'),
  ], data(balance), read('H1', { account: 'A' }, balance));
  forum.setIdentityFault('unverified');
  const unverified = { status: 'identity_unverified', account: 'A', dispatch: 'not_dispatched' };
  await runCase('unverified-identity-stops', 'H1', { account: 'A' }, [
    request('status', 'A', 'unverified'), request('native-identity', 'A', 'unverified'),
  ], data(unverified, true), read('H1', { account: 'A' }, unverified, true), 'first identity read and native fallback');
  forum.setIdentityFault('B');
  const wrong = { status: 'wrong_account', account: 'A', nextStep: 'check_private_sign_in_setup',
    guidance: 'Configure TSDM_SIGN_IN_DIR as an absolute owner-only directory and restart this harness. Run recover_sign_in explicitly before starting new work.',
    dispatch: 'not_dispatched' };
  await runCase('wrong-uid-stops', 'H1', { account: 'A' }, [request('status', 'A', 'B')],
    data(wrong, true), read('H1', { account: 'A' }, wrong, true), 'first identity response reports B');
  forum.setIdentityFault(null);
  await runCase('wrong-uid-attention-stops-new-work-until-recovery', 'H1', { account: 'A' }, [],
    data(wrong, true), read('H1', { account: 'A' }, wrong, true));
  const ordinary = { account: 'A', method: 'ordinary' };
  const verified = { status: 'verified', account: 'A', uid: '101' };
  await runCase('deliberate-ordinary-recovery-after-wrong-uid', 'H1', ordinary, [
    request('status', 'guest', 'guest'), request('login-form', 'guest'), request('login-submit', 'A'), request('status', 'A', 'A'),
  ], data(verified), call('H1', 'recover_sign_in', ordinary, verified));
  const missing = { status: 'account_required' };
  await runCase('selection-required', 'H1', {}, [], data(missing, true), read('H1', {}, missing, true));
  const unapproved = { status: 'account_not_approved' };
  await runCase('unapproved-b-stops', 'H1', { account: 'B' }, [],
    data(unapproved, true), read('H1', { account: 'B' }, unapproved, true));
  await launch('H2');
  const empty = { accounts: [] };
  await runCase('empty-approvals', 'H2', {}, [], data(empty), call('H2', 'list_approved_accounts', {}, empty));
  await runCase('approval-is-per-harness', 'H2', { account: 'A' }, [],
    data(unapproved, true), read('H2', { account: 'A' }, unapproved, true));
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  for (const [name, harness] of harnesses) {
    await harness.close();
    if (harness.stderrBytes() > 0) (report.unexpectedStderr ??= []).push(name);
  }
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
report.verdict = report.cases.length > 0 && !report.setupFailure && !report.unexpectedStderr &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #17 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
