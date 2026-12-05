import { containsPrivateValue, writeReplayEvidence } from './replay-evidence.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { balances, type FixtureAccount, type ForumRequest } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson, type Harness } from './harness.mts';
import { startSignInForum, type StatusFault, type LoginFault } from './sign-in-forum.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type Facts = Record<string, unknown>;
type Verdict = 'pass' | 'fail';


type Forum = Awaited<ReturnType<typeof startSignInForum>>;
type HarnessName = 'H1' | 'H2' | 'H3';
type BrowserExport = Awaited<ReturnType<Forum['completeBrowserSignIn']>>;
type Observation = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof counts>; result: Facts };
type Scenario = { id: string; reset: { sharedPoolFiles: number; signedInSessions: number; approvals: Record<string, string[]>;
  privateDirectoryPerHarness: boolean }; cases: { id: string; input: Facts; expected: Observation; observed: Observation; verdict: Verdict }[];
  privacyVerified?: boolean; setupFailure?: string; unexpectedStderr?: string[]; verdict?: Verdict };
const handoffSchema = z.object({ account: z.string(), reason: z.string(), sessionFile: z.string(), loginUrl: z.url() });
const scenarios: Scenario[] = [];
const secrets: string[] = [];
const reportPath = 'artifacts/ticket-19.json';
const approvals = { H1: ['A', 'B'], H2: ['A'], H3: [] };
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hashes = await Promise.all(['forum.mts', 'harness.mts', 'sign-in-forum.mts'].map(async (name) => {
  const bytes = await readFile(new URL(name, import.meta.url));
  return [name, createHash('sha256').update(bytes).digest('hex')];
}));
const report = {
  ticket: 19,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: Object.fromEntries(hashes), accounts: balances },
  scenarios,
};

const request = (operation: string, actor = 'guest', session: string | null = null, extras: Facts = {}): ForumRequest => ({
  operation, actor, session, method: ['login-submit', 'browser-submit'].includes(operation) ? 'POST' : 'GET', ...extras,
});
const status = (actor = 'guest', session: string | null = null, identity = actor) => request('status', actor, session, { identity });
const native = (actor = 'guest', session: string | null = null) => request('native-identity', actor, session, { identity: 'unverified' });
const form = request('login-form');
const submit = (session: string | null = null) => request('login-submit', 'A', session);
const ordinary = (session: string) => [status(), form, submit(session), status('A', session)];
const readTrace = (session: string) => [status('A', session), status('A', session), request('balance', 'A', session, { spendableTsb: 3 })];
const browserTrace = (actor: FixtureAccount, session: string) => [request('browser-form'), request('browser-submit', 'guest', null, { authenticated: actor, issued: session })];
const counts = (requests: ForumRequest[]) => {
  const count = (operation: string) => requests.filter((entry) => entry.operation === operation).length;
  return {
    total: requests.length, status: count('status'), nativeIdentity: count('native-identity'),
    loginSubmissions: count('login-submit'), browserSubmissions: count('browser-submit'),
    balance: count('balance') + count('balance-interrupted'),
    workAsB: requests.filter(({ actor, operation }) => actor === 'B' && !['status', 'native-identity'].includes(operation)).length,
    unexpected: count('unexpected') + count('fixture-error'),
  };
};

const data = (value: Facts, isError = false) => ({ outcome: 'tool-result', isError, data: value });
const verified = { status: 'verified', account: 'A', uid: '101' };
const wallet = { status: 'ok', account: 'A', uid: '101', amount: 3, creditType: 'tsb', creditName: '天使币' };
const denied = { status: 'account_not_approved' };
const unverified = { status: 'identity_unverified', account: 'A' };
const limited = { status: 'rate_limited', account: 'A', retryAfterSeconds: 1 };
const possibleLogin = { loginDispatch: 'possible', nextStep: 'deliberate_recovery' };
const browser = { status: 'sign_in_required', account: 'A', nextStep: 'private_browser_sign_in' };
const wrong = { ...browser, status: 'wrong_account' };
const beforeWork = (value: Facts) => ({ ...value, dispatch: 'not_dispatched' });
const balanceTool = 'read_spendable_balance';
const recoveryTool = 'recover_sign_in';
const account = { account: 'A' };
const useBrowser = { ...account, method: 'browser' };
const useOrdinary = { ...account, method: 'ordinary' };

type ScenarioContext = {
  forum: Forum;
  launch(name: HarnessName): Promise<{ connected: boolean; independentProcess: boolean }>;
  check(id: string, input: Facts, orderedRequests: ForumRequest[], result: Facts, invoke: () => Promise<Facts>): Promise<void>;
  call(harness: HarnessName, tool: string, args: Facts, expected: Facts, isError?: boolean): Promise<Facts>;
  inspectHandoff(name: HarnessName, reason: string): Promise<{ facts: { matchesExpected: boolean; ownerOnly: boolean };
    directory: string; handoff: z.infer<typeof handoffSchema> }>;
  emptyMailbox(name: HarnessName): Promise<boolean>;
};

async function scenario(id: string, activeHarnesses: HarnessName[], run: (context: ScenarioContext) => Promise<void>) {
  const entry: Scenario = { id, reset: { sharedPoolFiles: 1, signedInSessions: 0, approvals: Object.fromEntries(
    activeHarnesses.map((name) => [name, approvals[name]])), privateDirectoryPerHarness: true }, cases: [] };
  report.scenarios.push(entry);
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-19-'));
  let forum: Forum | undefined;
  const clients = new Map<HarnessName, Harness>();
  const privateDirs = new Map<HarnessName, string>();
  const receiptIsSafe = { value: true };
  try {
    const currentForum = await startSignInForum(directory);
    forum = currentForum;
    const pool = await writePrivateJson(join(directory, 'pool.json'), { origin: currentForum.origin, accounts: currentForum.accounts });
    const privateValues = [currentForum.origin, directory, ...Object.values(currentForum.accounts).flatMap(({ identifier, password }) => [identifier, password])];

    async function launch(name: HarnessName) {
      const signInDir = await mkdtemp(join(directory, `${name}-`));
      const approvalsForHarness = name === 'H3' ? undefined : approvals[name];
      const client = await startHarness({ name, pool, approvals: approvalsForHarness, certificate: currentForum.certificate, directory, signInDir });
      const independentProcess = Number.isSafeInteger(client.pid) && [...clients.values()].every(({ pid }) => pid !== client.pid);
      privateDirs.set(name, signInDir);
      clients.set(name, client);
      return { connected: true, independentProcess };
    }

    async function check(id: string, input: Facts, orderedRequests: ForumRequest[], result: Facts, invoke: () => Promise<Facts>) {
      const start = currentForum.requests.length;
      let observedResult;
      try {
        observedResult = await invoke();
      } catch {
        observedResult = { outcome: 'replay-step-failed' };
      }
      const requests = currentForum.requests.slice(start);
      const expected = { orderedRequests, counts: counts(orderedRequests), result };
      const observed = { orderedRequests: requests, counts: counts(requests), result: observedResult };
      entry.cases.push({ id, input, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
    }

    async function call(harness: HarnessName, tool: string, args: Facts, expected: Facts, isError = false) {
      try {
        const client = clients.get(harness);
        if (!client) throw new Error('Replay harness is unavailable.');
        const receipt = await client.call(tool, args);
        const raw = JSON.stringify(receipt);
        if (containsPrivateValue(raw, [...privateValues, ...currentForum.privateValues]) ||
            Object.keys(receipt).some((key) => !['isError', 'structuredContent', 'content'].includes(key))) {
          receiptIsSafe.value = false;
          return { outcome: 'unsafe-tool-result' };
        }
        return observeToolResult(receipt, expected, isError);
      } catch {
        return { outcome: 'harness-call-failed' };
      }
    }

    function privateDirectory(name: HarnessName): string {
      const root = privateDirs.get(name);
      if (!root) throw new Error('Replay mailbox is unavailable.');
      return root;
    }

    async function inspectHandoff(name: HarnessName, reason: string) {
      const root = privateDirectory(name);
      const folders = await readdir(root);
      if (folders.length !== 1 || !folders[0].startsWith('sign-in-')) throw new Error('Expected one private sign-in request');
      const directory = join(root, folders[0]);
      const path = join(directory, 'request.json');
      const handoff = handoffSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      const matchesExpected = handoff.account === 'A' && handoff.reason === reason && handoff.sessionFile === 'session.json' &&
        handoff.loginUrl === `${currentForum.origin}/member.php?mod=logging&action=login`;
      const ownerOnly = ((await stat(root)).mode & 0o077) === 0 && ((await stat(directory)).mode & 0o077) === 0 &&
        ((await stat(path)).mode & 0o077) === 0;
      return { facts: { matchesExpected, ownerOnly }, directory, handoff };
    }

    const emptyMailbox = async (name: HarnessName) => (await readdir(privateDirectory(name))).length === 0;
    await run({ forum: currentForum, launch, check, call, inspectHandoff, emptyMailbox });
    entry.privacyVerified = receiptIsSafe.value && !containsPrivateValue(JSON.stringify(entry), [...privateValues, ...currentForum.privateValues]);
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
  const statusFaults: StatusFault[] = ['unavailable', 'timeout', 'limited', 'busy'];
  for (const fault of statusFaults) {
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

const ambiguousLogin: LoginFault[] = ['lost-before-headers', 'lost-after-headers', 'limited'];
for (const fault of ambiguousLogin) {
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

const stoppedLogin: LoginFault[] = ['refused', 'wrong-uid'];
for (const fault of stoppedLogin) {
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

  async function challenge(harness: HarnessName, otherHarness?: HarnessName) {
    await check('challenge-stops-before-account-work', { harness, ...account, faultPoint: 'ordinary login requires a verification challenge' }, [status(), form],
      { caller: data(beforeWork(browser), true), handoff: fixtureHandoff, otherMailboxEmpty: true }, async () => ({
        caller: await call(harness, balanceTool, account, beforeWork(browser), true),
        handoff: (await inspectHandoff(harness, 'interactive_verification')).facts,
        otherMailboxEmpty: otherHarness ? await emptyMailbox(otherHarness) : true,
      }));
  }

  async function signInPrivately(id: string, harness: HarnessName, actor: FixtureAccount, session: string) {
    let browserExport: BrowserExport | undefined;
    await check(id, { harness, browserMember: actor }, browserTrace(actor, session),
      { browserReceivedSession: true }, async () => {
        const { handoff } = await inspectHandoff(harness, 'interactive_verification');
        browserExport = await forum.completeBrowserSignIn(handoff.loginUrl, actor);
        return { browserReceivedSession: browserExport.cookies.length === 1 };
      });
    if (!browserExport) throw new Error('Replay browser export is unavailable.');
    return browserExport;
  }

  async function placeExport(harness: HarnessName, browserExport: BrowserExport) {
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

const verdict = report.scenarios.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
const saved = await writeReplayEvidence(reportPath, { ...report, verdict }, secrets);
console.log(`Ticket #19 replay ${saved.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = saved.verdict === 'pass' ? 0 : 1;
