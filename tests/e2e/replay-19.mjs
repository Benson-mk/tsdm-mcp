import { containsPrivateValue, writeReplayEvidence } from './replay-evidence.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { balances } from './forum.mjs';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { startSignInForum } from './sign-in-forum.mjs';

const secrets = [];
const reportPath = 'artifacts/ticket-19.json';
const approvals = { H1: ['A', 'B'], H2: ['A'], H3: [] };
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const hashes = await Promise.all(['forum.mjs', 'harness.mjs', 'sign-in-forum.mjs'].map(async (name) => {
  const bytes = await readFile(new URL(name, import.meta.url));
  return [name, createHash('sha256').update(bytes).digest('hex')];
}));
const report = {
  ticket: 19,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: Object.fromEntries(hashes), accounts: balances },
  scenarios: [],
};

const request = (operation, actor = 'guest', session = null, extras = {}) => ({
  operation, actor, session, method: ['login-submit', 'browser-submit'].includes(operation) ? 'POST' : 'GET', ...extras,
});
const status = (actor = 'guest', session = null, identity = actor) => request('status', actor, session, { identity });
const native = (actor = 'guest', session = null) => request('native-identity', actor, session, { identity: 'unverified' });
const form = request('login-form');
const submit = (session = null) => request('login-submit', 'A', session);
const ordinary = (session) => [status(), form, submit(session), status('A', session)];
const readTrace = (session) => [status('A', session), status('A', session), request('balance', 'A', session, { spendableTsb: 3 })];
const browserTrace = (actor, session) => [request('browser-form'), request('browser-submit', 'guest', null, { authenticated: actor, issued: session })];
const counts = (requests) => {
  const count = (operation) => requests.filter((entry) => entry.operation === operation).length;
  return {
    total: requests.length, status: count('status'), nativeIdentity: count('native-identity'),
    loginSubmissions: count('login-submit'), browserSubmissions: count('browser-submit'),
    balance: count('balance') + count('balance-interrupted'),
    workAsB: requests.filter(({ actor, operation }) => actor === 'B' && !['status', 'native-identity'].includes(operation)).length,
    unexpected: count('unexpected') + count('fixture-error'),
  };
};

const data = (value, isError = false) => ({ outcome: 'tool-result', isError, data: value });
const verified = { status: 'verified', account: 'A', uid: '101' };
const wallet = { status: 'ok', account: 'A', uid: '101', amount: 3, creditType: 'tsb', creditName: '天使币' };
const denied = { status: 'account_not_approved' };
const unverified = { status: 'identity_unverified', account: 'A' };
const limited = { status: 'rate_limited', account: 'A', retryAfterSeconds: 1 };
const possibleLogin = { loginDispatch: 'possible', nextStep: 'deliberate_recovery' };
const browser = { status: 'sign_in_required', account: 'A', nextStep: 'private_browser_sign_in' };
const wrong = { ...browser, status: 'wrong_account' };
const beforeWork = (value) => ({ ...value, dispatch: 'not_dispatched' });
const balanceTool = 'read_spendable_balance';
const recoveryTool = 'recover_sign_in';
const account = { account: 'A' };
const useBrowser = { ...account, method: 'browser' };
const useOrdinary = { ...account, method: 'ordinary' };

async function scenario(id, activeHarnesses, run) {
  const entry = { id, reset: { sharedPoolFiles: 1, signedInSessions: 0, approvals: Object.fromEntries(
    activeHarnesses.map((name) => [name, approvals[name]])), privateDirectoryPerHarness: true }, cases: [] };
  report.scenarios.push(entry);
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-19-'));
  let forum;
  const clients = new Map();
  const privateDirs = new Map();
  const receiptIsSafe = { value: true };
  try {
    forum = await startSignInForum(directory);
    const pool = await writePrivateJson(join(directory, 'pool.json'), { origin: forum.origin, accounts: forum.accounts });
    const privateValues = [forum.origin, directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];

    async function launch(name) {
      const signInDir = await mkdtemp(join(directory, `${name}-`));
      const approvalsForHarness = name === 'H3' ? undefined : approvals[name];
      const client = await startHarness({ name, pool, approvals: approvalsForHarness, certificate: forum.certificate, directory, signInDir });
      const independentProcess = Number.isSafeInteger(client.pid) && [...clients.values()].every(({ pid }) => pid !== client.pid);
      privateDirs.set(name, signInDir);
      clients.set(name, client);
      return { connected: true, independentProcess };
    }

    async function check(id, input, orderedRequests, result, invoke) {
      const start = forum.requests.length;
      let observedResult;
      try {
        observedResult = await invoke();
      } catch {
        observedResult = { outcome: 'replay-step-failed' };
      }
      const requests = forum.requests.slice(start);
      const expected = { orderedRequests, counts: counts(orderedRequests), result };
      const observed = { orderedRequests: requests, counts: counts(requests), result: observedResult };
      entry.cases.push({ id, input, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
    }

    async function call(harness, tool, args, expected, isError = false) {
      try {
        const receipt = await clients.get(harness).call(tool, args);
        const raw = JSON.stringify(receipt);
        if (containsPrivateValue(raw, [...privateValues, ...forum.privateValues]) ||
            Object.keys(receipt).some((key) => !['isError', 'structuredContent', 'content'].includes(key))) {
          receiptIsSafe.value = false;
          return { outcome: 'unsafe-tool-result' };
        }
        return observeToolResult(receipt, expected, isError);
      } catch {
        return { outcome: 'harness-call-failed' };
      }
    }

    async function inspectHandoff(name, reason) {
      const root = privateDirs.get(name);
      const folders = await readdir(root);
      if (folders.length !== 1 || !folders[0].startsWith('sign-in-')) throw new Error('Expected one private sign-in request');
      const directory = join(root, folders[0]);
      const path = join(directory, 'request.json');
      const handoff = JSON.parse(await readFile(path, 'utf8'));
      const matchesExpected = handoff.account === 'A' && handoff.reason === reason && handoff.sessionFile === 'session.json' &&
        handoff.loginUrl === `${forum.origin}/member.php?mod=logging&action=login`;
      const ownerOnly = ((await stat(root)).mode & 0o077) === 0 && ((await stat(directory)).mode & 0o077) === 0 &&
        ((await stat(path)).mode & 0o077) === 0;
      return { facts: { matchesExpected, ownerOnly }, directory, handoff };
    }

    const emptyMailbox = async (name) => (await readdir(privateDirs.get(name))).length === 0;
    await run({ forum, launch, check, call, inspectHandoff, emptyMailbox });
    entry.privacyVerified = receiptIsSafe.value && !containsPrivateValue(JSON.stringify(entry), [...privateValues, ...forum.privateValues]);
  } catch {
    entry.setupFailure = 'fixture or replay setup failed';
  } finally {
    for (const [name, client] of clients) {
      await client.close();
      if (client.stderrBytes()) (entry.unexpectedStderr ??= []).push(name);
    }
    await forum?.close();
    if (forum) secrets.push(forum.origin, directory, ...forum.privateValues,
      ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password]));
    await rm(directory, { recursive: true, force: true });
  }
  entry.verdict = entry.privacyVerified && !entry.setupFailure && !entry.unexpectedStderr && entry.cases.length > 0 &&
    entry.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
}

const fixtureHandoff = { matchesExpected: true, ownerOnly: true };
const connected = { connected: true, independentProcess: true };

await scenario('confirmed-sign-out-and-interrupted-work', ['H1'], async ({ forum, launch, check, call }) => {
  await check('launch', { harness: 'H1' }, [], connected, () => launch('H1'));
  await check('verify-ordinary-on-confirmed-guest', { harness: 'H1', ...useOrdinary }, ordinary('session-1'), data(verified),
    () => call('H1', recoveryTool, useOrdinary, verified));
  forum.interruptNextBalance();
  const interrupted = { status: 'session_interrupted', account: 'A', dispatch: 'possible' };
  await check('sign-out-after-balance-dispatch', { harness: 'H1', ...account, faultPoint: 'expire A after the forum receives the balance request' }, [
    status('A', 'session-1'), status('A', 'session-1'), request('balance-interrupted', 'A', 'session-1'),
  ], data(interrupted, true), () => call('H1', balanceTool, account, interrupted, true));
  await check('recover-without-replaying-interrupted-work', { harness: 'H1', ...useOrdinary }, ordinary('session-2'), data(verified),
    () => call('H1', recoveryTool, useOrdinary, verified));
  await check('start-deliberate-new-work-after-recovery', { harness: 'H1', ...account }, readTrace('session-2'), data(wallet),
    () => call('H1', balanceTool, account, wallet));
  forum.interruptNextBalance('lost-response');
  const unknown = { status: 'outcome_unknown', account: 'A', dispatch: 'possible' };
  await check('lost-work-response-after-dispatch-is-unknown', { harness: 'H1', ...account, faultPoint: 'expire A and drop the balance response body' }, [
    status('A', 'session-2'), status('A', 'session-2'), request('balance-interrupted', 'A', 'session-2'),
  ], data(unknown, true), () => call('H1', balanceTool, account, unknown, true));
  await check('recover-again-with-zero-automatic-replays', { harness: 'H1', ...useOrdinary }, ordinary('session-3'), data(verified),
    () => call('H1', recoveryTool, useOrdinary, verified));
});

await scenario('identity-faults-and-cooldown', ['H1'], async ({ forum, launch, check, call }) => {
  await check('launch', { harness: 'H1' }, [], connected, () => launch('H1'));
  for (const fault of ['unavailable', 'timeout', 'limited', 'busy']) {
    forum.setStatusFault(fault);
    const isLimited = ['limited', 'busy'].includes(fault);
    const expected = beforeWork(isLimited ? limited : unverified);
    const trace = [status('guest', null, fault), ...(!isLimited ? [native()] : [])];
    await check(`identity-${fault}-stops-before-dispatch`, { harness: 'H1', ...account, faultPoint: 'identity status request' },
      trace, data(expected, true), () => call('H1', balanceTool, account, expected, true));
    if (isLimited) {
      await check(`cooldown-after-${fault}-blocks-deliberate-ordinary-recovery`, { harness: 'H1', ...useOrdinary }, [], data(limited, true),
        () => call('H1', recoveryTool, useOrdinary, limited, true));
      await setTimeout(1150);
    }
  }
  forum.setStatusFault(undefined);
  await check('verify-when-forum-allows', { harness: 'H1', ...useOrdinary }, ordinary('session-1'), data(verified),
    () => call('H1', recoveryTool, useOrdinary, verified));
});

for (const fault of ['lost-before-headers', 'lost-after-headers', 'limited']) {
  await scenario(fault === 'limited' ? 'login-submission-rate-limit' : fault, ['H1'], async ({ forum, launch, check, call }) => {
    await check('launch', { harness: 'H1' }, [], connected, () => launch('H1'));
    forum.setLoginFault(fault);
    if (fault === 'lost-after-headers') {
      await check('lost-receipt-with-cookie-verifies-before-work', { harness: 'H1', ...account, faultPoint: fault }, [
        ...ordinary('session-1'), status('A', 'session-1'), request('balance', 'A', 'session-1', { spendableTsb: 3 }),
      ], data(wallet), () => call('H1', balanceTool, account, wallet));
      return;
    }
    const unknown = { ...unverified, ...possibleLogin };
    const expected = fault === 'limited' ? { ...limited, loginDispatch: 'possible' } : unknown;
    const trace = [status(), form, submit(fault === 'limited' ? null : 'session-1'), ...(fault === 'limited' ? [] : [status()])];
    await check('single-submission-with-unresolved-receipt', { harness: 'H1', ...useOrdinary, faultPoint: fault },
      trace, data(expected, true), () => call('H1', recoveryTool, useOrdinary, expected, true));
    if (fault === 'limited') {
      await check('login-cooldown-stops-all-follow-up-traffic', { harness: 'H1', ...useOrdinary }, [], data(limited, true),
        () => call('H1', recoveryTool, useOrdinary, limited, true));
      await setTimeout(1150);
    }
    await check('guest-recheck-does-not-automatically-resubmit', { harness: 'H1', ...account }, [status()],
      data(beforeWork(unknown), true), () => call('H1', balanceTool, account, beforeWork(unknown), true));
    const session = fault === 'limited' ? 'session-1' : 'session-2';
    await check('explicit-ordinary-recovery-checks-guest-first', { harness: 'H1', ...useOrdinary }, ordinary(session),
      data(verified), () => call('H1', recoveryTool, useOrdinary, verified));
    await check('new-work-after-verified-recovery', { harness: 'H1', ...account }, readTrace(session),
      data(wallet), () => call('H1', balanceTool, account, wallet));
  });
}

for (const fault of ['refused', 'wrong-uid']) {
  await scenario(`login-${fault}`, ['H1'], async ({ forum, launch, check, call, inspectHandoff, emptyMailbox }) => {
    await check('launch', { harness: 'H1' }, [], connected, () => launch('H1'));
    forum.setLoginFault(fault);
    const expected = fault === 'refused' ? browser : wrong;
    await check('private-next-step-after-login-stops', { harness: 'H1', ...account, faultPoint: fault }, [
      status(), form, submit(fault === 'refused' ? null : 'session-1'),
    ], { caller: data(beforeWork(expected), true), handoff: fixtureHandoff }, async () => {
      const caller = await call('H1', balanceTool, account, beforeWork(expected), true);
      const { facts } = await inspectHandoff('H1', fault === 'refused' ? 'login_refused' : 'different_member');
      return { caller, handoff: facts };
    });
    await check('repeat-work-does-not-retry-login', { harness: 'H1', ...account }, [], data(beforeWork(expected), true),
      () => call('H1', balanceTool, account, beforeWork(expected), true));
    const session = fault === 'refused' ? 'session-1' : 'session-2';
    await check('deliberate-recovery-clears-private-request', { harness: 'H1', ...useOrdinary }, ordinary(session),
      { caller: data(verified), privateRequestCleared: true }, async () => ({
        caller: await call('H1', recoveryTool, useOrdinary, verified), privateRequestCleared: await emptyMailbox('H1'),
      }));
  });
}

await scenario('requester-private-browser-recovery', ['H1', 'H2', 'H3'], async ({ forum, launch, check, call, inspectHandoff, emptyMailbox }) => {
  await check('launch-H1', { harness: 'H1' }, [], connected, () => launch('H1'));
  await check('initially-verified-A', { harness: 'H1', ...useOrdinary }, ordinary('session-1'), data(verified),
    () => call('H1', recoveryTool, useOrdinary, verified));
  if (!forum.expireSession('session-1')) throw new Error('Fixture session was not established.');
  forum.setChallenge(true);

  async function challenge(harness, otherHarness) {
    await check('challenge-stops-before-account-work', { harness, ...account, faultPoint: 'ordinary login requires a verification challenge' }, [status(), form],
      { caller: data(beforeWork(browser), true), handoff: fixtureHandoff, otherMailboxEmpty: true }, async () => ({
        caller: await call(harness, balanceTool, account, beforeWork(browser), true),
        handoff: (await inspectHandoff(harness, 'interactive_verification')).facts,
        otherMailboxEmpty: otherHarness ? await emptyMailbox(otherHarness) : true,
      }));
  }

  async function signInPrivately(id, harness, actor, session) {
    let browserExport;
    await check(id, { harness, browserMember: actor }, browserTrace(actor, session),
      { browserReceivedSession: true }, async () => {
        const { handoff } = await inspectHandoff(harness, 'interactive_verification');
        browserExport = await forum.completeBrowserSignIn(handoff.loginUrl, actor);
        return { browserReceivedSession: browserExport.cookies.length === 1 };
      });
    return browserExport;
  }

  async function placeExport(harness, browserExport) {
    const { directory } = await inspectHandoff(harness, 'interactive_verification');
    const incoming = await writePrivateJson(join(directory, 'incoming.json'), browserExport);
    await rename(incoming, join(directory, 'session.json'));
  }

  await challenge('H1');
  const wrongExport = await signInPrivately('member-completes-browser-sign-in-as-B', 'H1', 'B', 'session-2');
  await check('browser-completion-alone-does-not-resume', { harness: 'H1', ...useBrowser, cookieExported: false }, [], data(browser, true),
    () => call('H1', recoveryTool, useBrowser, browser, true));
  const foreign = { cookies: wrongExport.cookies.map((cookie) => ({ ...cookie, domain: 'unrelated.test' })) };
  await placeExport('H1', foreign);
  const invalid = { ...browser, status: 'session_import_invalid' };
  await check('foreign-domain-export-is-rejected-locally', { harness: 'H1', ...useBrowser }, [], data(invalid, true),
    () => call('H1', recoveryTool, useBrowser, invalid, true));
  await placeExport('H1', wrongExport);
  await check('browser-import-for-B-fails-fresh-UID-check', { harness: 'H1', ...useBrowser, importedFixtureMember: 'B' }, [status('B', 'session-2')],
    data(wrong, true), () => call('H1', recoveryTool, useBrowser, wrong, true));
  await check('wrong-export-does-not-enable-new-work', { harness: 'H1', ...account }, [], data(beforeWork(browser), true),
    () => call('H1', balanceTool, account, beforeWork(browser), true));
  const stale = await signInPrivately('member-completes-browser-sign-in-before-expiry', 'H1', 'A', 'session-3');
  if (!forum.expireSession('session-3')) throw new Error('Fixture browser session was not established.');
  await placeExport('H1', stale);
  const expired = { ...browser, status: 'identity_unverified' };
  await check('expired-browser-jar-is-verified-as-guest', { harness: 'H1', ...useBrowser }, [status()], data(expired, true),
    () => call('H1', recoveryTool, useBrowser, expired, true));
  const correct = await signInPrivately('member-completes-browser-sign-in-as-A', 'H1', 'A', 'session-4');
  const flag = { ...correct.cookies[0], name: 'fixture-flag', value: '' };
  await placeExport('H1', { cookies: [...correct.cookies, flag] });
  await check('actual-browser-jar-must-verify-before-adoption', { harness: 'H1', ...useBrowser }, [status('A', 'session-4')],
    { caller: data(verified), privateRequestCleared: true }, async () => ({
      caller: await call('H1', recoveryTool, useBrowser, verified), privateRequestCleared: await emptyMailbox('H1'),
    }));
  await check('H1-new-work-uses-imported-session', { harness: 'H1', ...account }, readTrace('session-4'), data(wallet),
    () => call('H1', balanceTool, account, wallet));

  await check('launch-already-approved-H2', { harness: 'H2' }, [], connected, () => launch('H2'));
  await challenge('H2', 'H1');
  await check('H1-continues-on-its-original-session', { harness: 'H1', ...account, H2RequiresAttention: true }, readTrace('session-4'),
    data(wallet), () => call('H1', balanceTool, account, wallet));
  const second = await signInPrivately('member-completes-browser-sign-in-as-A', 'H2', 'A', 'session-5');
  await placeExport('H2', second);
  await check('H2-verifies-its-own-import', { harness: 'H2', ...useBrowser }, [status('A', 'session-5')],
    data(verified), () => call('H2', recoveryTool, useBrowser, verified));
  await check('H2-new-work-uses-its-own-session', { harness: 'H2', ...account }, readTrace('session-5'), data(wallet),
    () => call('H2', balanceTool, account, wallet));

  await check('launch-unapproved-H3', { harness: 'H3' }, [], connected, () => launch('H3'));
  await check('unapproved-harness-receives-no-handoff-or-access', { harness: 'H3', ...useBrowser }, [],
    { caller: data(denied, true), noPrivateRequest: true }, async () => ({
      caller: await call('H3', recoveryTool, useBrowser, denied, true), noPrivateRequest: await emptyMailbox('H3'),
    }));
});

report.verdict = report.scenarios.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
const saved = await writeReplayEvidence(reportPath, report, secrets);
console.log(`Ticket #19 replay ${saved.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = saved.verdict === 'pass' ? 0 : 1;
