import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { balances, startForum, type FixtureAccount, type ForumRequest } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson, type Harness } from './harness.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type Facts = Record<string, unknown>;
type Verdict = 'pass' | 'fail';


type Forum = Awaited<ReturnType<typeof startForum>>;
type HarnessName = 'H1' | 'H2' | 'H3';
type Reset = { poolFiles: number; approvals: Partial<Record<HarnessName, string[]>>; signedInSessions: number;
  startupOrder?: readonly [HarnessName, HarnessName]; unavailableAccount?: FixtureAccount };
type Observed = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof count>; result: Facts };
type ReplayScenario = { id: string; reset: Reset;
  cases: { id: string; input: Facts; expected: Observed; observed: Observed; verdict: Verdict }[];
  setupFailure?: string; unexpectedStderr?: string[]; verdict?: Verdict };
const scenarios: ReplayScenario[] = [];

const reportPath = 'artifacts/ticket-18.json';
const approvals: Record<HarnessName, FixtureAccount[]> = { H1: ['A', 'B'], H2: ['A'], H3: [] };
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const fixtureHashes = await Promise.all(['forum.mts', 'harness.mts'].map(async (file) => {
  const source = await readFile(new URL(file, import.meta.url));
  return [file, createHash('sha256').update(source).digest('hex')];
}));
const report = {
  ticket: 18,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: Object.fromEntries(fixtureHashes), accounts: balances },
  scenarios,
};

const data = (value: Facts, isError = false) => ({ outcome: 'tool-result', isError, data: value });
const list = (names: FixtureAccount[]) => ({ accounts: names.map((account) => ({ account, uid: balances[account].uid })) });
const balance = (account: FixtureAccount, amount = balances[account].spendableTsb) => ({
  status: 'ok', account, uid: balances[account].uid, amount, creditType: 'tsb', creditName: '天使币',
});
const denied = { status: 'account_not_approved' };
const status = (actor: string, session: string | null = null): ForumRequest => ({ operation: 'status', method: 'GET', actor, identity: actor, session });
const verifiedRead = (actor: FixtureAccount, session: string, spendableTsb = balances[actor].spendableTsb): ForumRequest[] => [
  status(actor, session), status(actor, session), { operation: 'balance', method: 'GET', actor, spendableTsb, session },
];
const firstRead = (actor: FixtureAccount, session: string): ForumRequest[] => [
  status('guest'), { operation: 'login-form', method: 'GET', actor: 'guest', session: null },
  { operation: 'login-submit', method: 'POST', actor, session }, ...verifiedRead(actor, session),
];
function count(requests: ForumRequest[]) {
  const operation = (kind: string) => requests.filter((entry) => entry.operation === kind).length;
  return {
    total: requests.length, balance: operation('balance'), login: operation('login-submit'),
    logout: operation('logout'), bank: operation('bank'),
    asA: requests.filter(({ actor }) => actor === 'A').length,
    asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: operation('unexpected') + operation('fixture-error'),
  };
}

async function observe<Result>(promise: Promise<Result>) {
  return Promise.race([
    promise,
    setTimeout(5_000, null, { ref: false }).then(() => { throw new Error('Fixture milestone timed out'); }),
  ]);
}

type ScenarioContext = {
  forum: Forum;
  check(id: string, input: Facts, orderedRequests: ForumRequest[], result: Facts, invoke: () => Promise<Facts>): Promise<void>;
  launch(name: HarnessName): Promise<{ connected: boolean; independentProcess: boolean }>;
  close(name: HarnessName): Promise<boolean>;
  call(name: HarnessName, tool: string, args: Facts, expected: Facts, isError?: boolean): Promise<Facts>;
};

async function runScenario(id: string, reset: Reset, run: (context: ScenarioContext) => Promise<void>) {
  const scenario: ReplayScenario = { id, reset, cases: [] };
  report.scenarios.push(scenario);
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-18-'));
  let forum: Forum | undefined;
  const harnesses = new Map<HarnessName, Harness>();
  const stopped = new Set<HarnessName>();
  try {
    const currentForum = await startForum(directory, { traceSessions: true });
    forum = currentForum;
    const accounts = reset.unavailableAccount === 'B'
      ? { ...currentForum.accounts, B: { uid: balances.B.uid } }
      : currentForum.accounts;
    const pool = await writePrivateJson(join(directory, 'pool.json'), { origin: currentForum.origin, accounts });

    async function check(id: string, input: Facts, orderedRequests: ForumRequest[], result: Facts, invoke: () => Promise<Facts>) {
      const start = currentForum.requests.length;
      let observedResult;
      try {
        observedResult = await invoke();
      } catch {
        observedResult = { outcome: 'replay-step-failed' };
      }
      const requests = currentForum.requests.slice(start);
      const expected = { orderedRequests, counts: count(orderedRequests), result };
      const observed = { orderedRequests: requests, counts: count(requests), result: observedResult };
      scenario.cases.push({ id, input, expected, observed,
        verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
    }

    async function launch(name: HarnessName) {
      const selected = name === 'H3' ? undefined : approvals[name];
      const client = await startHarness({ name, pool, approvals: selected, certificate: currentForum.certificate, directory });
      const independentProcess = Number.isSafeInteger(client.pid) &&
        Array.from(harnesses.values()).every(({ pid }) => pid !== client.pid);
      harnesses.set(name, client);
      return { connected: true, independentProcess };
    }

    async function close(name: HarnessName) {
      const client = harnesses.get(name);
      if (!client) throw new Error('Replay harness is unavailable.');
      await client.close();
      await observe(client.exited);
      stopped.add(name);
      return true;
    }

    async function call(name: HarnessName, tool: string, args: Facts, expected: Facts, isError = false) {
      const client = harnesses.get(name);
      if (!client) return { outcome: 'no-stdio-connection' };
      try {
        return observeToolResult(await client.call(tool, args), expected, isError);
      } catch {
        return { outcome: 'harness-call-failed' };
      }
    }

    await run({ forum: currentForum, check, launch, close, call });
  } catch {
    scenario.setupFailure = 'fixture or harness setup failed';
  } finally {
    for (const [name, client] of harnesses) {
      if (!stopped.has(name)) await client.close();
      if (client.stderrBytes()) (scenario.unexpectedStderr ??= []).push(name);
    }
    await forum?.close();
    await rm(directory, { recursive: true, force: true });
  }
  scenario.verdict = !scenario.setupFailure && !scenario.unexpectedStderr && scenario.cases.length > 0 &&
    scenario.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
}

const startupOrders = [['H1', 'H2'], ['H2', 'H1']] as const;
for (const startupOrder of startupOrders) {
  const [first, survivor] = startupOrder;
  await runScenario(`start-${first}-first`, {
    poolFiles: 1, approvals, signedInSessions: 0, startupOrder,
  }, async ({ forum, check, launch, close, call }) => {
    const sessionA = { H1: first === 'H1' ? 'session-1' : 'session-2', H2: first === 'H2' ? 'session-1' : 'session-2' };
    const sessionB = 'session-3';
    const read = (harness: HarnessName, account: FixtureAccount, expected = balance(account)) =>
      call(harness, 'read_spendable_balance', { account }, expected);
    for (const harness of startupOrder) {
      const approved = list(approvals[harness]);
      await check('independent-startup', { harness, approvals: approvals[harness] }, [],
        { connected: true, independentProcess: true }, () => launch(harness));
      await check('list-approvals', { harness }, [], data(approved),
        () => call(harness, 'list_approved_accounts', {}, approved));
      await check('first-read-as-A', { harness, account: 'A' }, firstRead('A', sessionA[harness]),
        data(balance('A')), () => read(harness, 'A'));
    }
    await check('H2-cannot-read-B', { harness: 'H2', account: 'B' }, [], data(denied, true),
      () => call('H2', 'read_spendable_balance', { account: 'B' }, denied, true));
    await check('H2-cannot-read-B-by-uid', { harness: 'H2', account: '202' }, [], data(denied, true),
      () => call('H2', 'read_spendable_balance', { account: '202' }, denied, true));
    await check('H1-can-read-B', { harness: 'H1', account: 'B' }, firstRead('B', sessionB),
      data(balance('B')), () => read('H1', 'B'));

    async function overlap(firstActor: FixtureAccount, secondAmount: number, changeWallet = false) {
      const hold = forum.holdNextBalance();
      const fromH1 = read('H1', firstActor);
      try {
        const heldRequest = await observe(hold.entered);
        if (changeWallet) forum.setSpendableTsb('A', secondAmount);
        const H2 = await observe(read('H2', 'A', balance('A', secondAmount)));
        hold.release();
        return { heldRequest, H2, H1: await fromH1 };
      } finally {
        hold.release();
        await fromH1;
        if (changeWallet) forum.setSpendableTsb('A', balances.A.spendableTsb);
      }
    }

    await check('overlap-different-accounts', { H1: 'B', H2: 'A', faultPoint: 'hold H1’s balance response until H2 receives its result' }, [
      ...verifiedRead('B', sessionB), ...verifiedRead('A', sessionA.H2),
    ], { heldRequest: { actor: 'B', session: sessionB, spendableTsb: 91 }, H2: data(balance('A')), H1: data(balance('B')) },
    () => overlap('B', balances.A.spendableTsb));
    await check('overlap-same-account', { H1: 'A', H2: 'A', faultPoint: 'hold H1’s 3-tsb response, change the wallet to 4 tsb, and let H2 finish first' }, [
      ...verifiedRead('A', sessionA.H1, 3), ...verifiedRead('A', sessionA.H2, 4),
    ], { heldRequest: { actor: 'A', session: sessionA.H1, spendableTsb: 3 }, H2: data(balance('A', 4)), H1: data(balance('A')) },
    () => overlap('A', 4, true));

    await check('third-harness-starts-after-approved-reads', { harness: 'H3', approvalFile: false }, [],
      { connected: true, independentProcess: true }, () => launch('H3'));
    await check('third-harness-sees-no-accounts', { harness: 'H3' }, [], data(list([])),
      () => call('H3', 'list_approved_accounts', {}, list([])));
    await check('third-harness-cannot-use-A', { harness: 'H3', account: 'A' }, [], data(denied, true),
      () => call('H3', 'read_spendable_balance', { account: 'A' }, denied, true));

    await check('survivor-finishes-during-peer-shutdown', {
      harness: survivor, account: 'A', closes: first, faultPoint: 'close the peer while the survivor’s balance response is held',
    }, verifiedRead('A', sessionA[survivor]), {
      heldRequest: { actor: 'A', session: sessionA[survivor], spendableTsb: 3 }, peerExited: true, caller: data(balance('A')),
    }, async () => {
      const hold = forum.holdNextBalance();
      const pending = read(survivor, 'A');
      try {
        const heldRequest = await observe(hold.entered);
        const peerExited = await close(first);
        hold.release();
        return { heldRequest, peerExited, caller: await pending };
      } finally {
        hold.release();
        await pending;
      }
    });
    await check('survivor-reads-after-peer-exits', { harness: survivor, account: 'A', closed: first },
      verifiedRead('A', sessionA[survivor]), data(balance('A')), () => read(survivor, 'A'));
  });
}

await runScenario('unapproved-incomplete-record', {
  poolFiles: 1, approvals: { H2: ['A'] }, signedInSessions: 0, unavailableAccount: 'B',
}, async ({ check, launch, call }) => {
  await check('private-pool-entry-does-not-block-other-harness', { harness: 'H2', approvals: ['A'] }, [],
    { connected: true, independentProcess: true }, () => launch('H2'));
  await check('list-approvals-with-incomplete-unapproved-record', { harness: 'H2' }, [], data(list(['A'])),
    () => call('H2', 'list_approved_accounts', {}, list(['A'])));
  await check('read-A-with-incomplete-unapproved-record', { harness: 'H2', account: 'A' },
    firstRead('A', 'session-1'), data(balance('A')),
    () => call('H2', 'read_spendable_balance', { account: 'A' }, balance('A')));
});

const verdict = report.scenarios.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify({ ...report, verdict }, null, 2)}\n`);
console.log(`Ticket #18 replay ${verdict}. Evidence written to ${reportPath}.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
