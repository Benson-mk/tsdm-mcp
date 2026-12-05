import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { balances, startForum } from './forum.mjs';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mjs';

const reportPath = 'artifacts/ticket-18.json';
const approvals = { H1: ['A', 'B'], H2: ['A'], H3: [] };
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const fixtureHashes = await Promise.all(['forum.mjs', 'harness.mjs'].map(async (file) => {
  const source = await readFile(new URL(file, import.meta.url));
  return [file, createHash('sha256').update(source).digest('hex')];
}));
const report = {
  ticket: 18,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: Object.fromEntries(fixtureHashes), accounts: balances },
  scenarios: [],
};

const data = (value, isError = false) => ({ outcome: 'tool-result', isError, data: value });
const list = (names) => ({ accounts: names.map((account) => ({ account, uid: balances[account].uid })) });
const balance = (account, amount = balances[account].spendableTsb) => ({
  status: 'ok', account, uid: balances[account].uid, amount, creditType: 'tsb', creditName: '天使币',
});
const denied = { status: 'account_not_approved' };
const status = (actor, session = null) => ({ operation: 'status', method: 'GET', actor, identity: actor, session });
const verifiedRead = (actor, session, spendableTsb = balances[actor].spendableTsb) => [
  status(actor, session), status(actor, session), { operation: 'balance', method: 'GET', actor, spendableTsb, session },
];
const firstRead = (actor, session) => [
  status('guest'), { operation: 'login-form', method: 'GET', actor: 'guest', session: null },
  { operation: 'login-submit', method: 'POST', actor, session }, ...verifiedRead(actor, session),
];
function count(requests) {
  const operation = (kind) => requests.filter((entry) => entry.operation === kind).length;
  return {
    total: requests.length, balance: operation('balance'), login: operation('login-submit'),
    logout: operation('logout'), bank: operation('bank'),
    asA: requests.filter(({ actor }) => actor === 'A').length,
    asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: operation('unexpected') + operation('fixture-error'),
  };
}

async function observe(promise) {
  return Promise.race([
    promise,
    setTimeout(5_000, null, { ref: false }).then(() => { throw new Error('Fixture milestone timed out'); }),
  ]);
}

async function runScenario(id, reset, run) {
  const scenario = { id, reset, cases: [] };
  report.scenarios.push(scenario);
  const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-18-'));
  let forum;
  const harnesses = new Map();
  const stopped = new Set();
  try {
    forum = await startForum(directory, { traceSessions: true });
    const accounts = reset.unavailableAccount === 'B'
      ? { ...forum.accounts, B: { uid: balances.B.uid } }
      : forum.accounts;
    const pool = await writePrivateJson(join(directory, 'pool.json'), { origin: forum.origin, accounts });

    async function check(id, input, orderedRequests, result, invoke) {
      const start = forum.requests.length;
      let observedResult;
      try {
        observedResult = await invoke();
      } catch {
        observedResult = { outcome: 'replay-step-failed' };
      }
      const requests = forum.requests.slice(start);
      const expected = { orderedRequests, counts: count(orderedRequests), result };
      const observed = { orderedRequests: requests, counts: count(requests), result: observedResult };
      scenario.cases.push({ id, input, expected, observed,
        verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
    }

    async function launch(name) {
      const selected = name === 'H3' ? undefined : approvals[name];
      const client = await startHarness({ name, pool, approvals: selected, certificate: forum.certificate, directory });
      const independentProcess = Number.isSafeInteger(client.pid) &&
        Array.from(harnesses.values()).every(({ pid }) => pid !== client.pid);
      harnesses.set(name, client);
      return { connected: true, independentProcess };
    }

    async function close(name) {
      const client = harnesses.get(name);
      await client.close();
      await observe(client.exited);
      stopped.add(name);
      return true;
    }

    async function call(name, tool, args, expected, isError = false) {
      const client = harnesses.get(name);
      if (!client) return { outcome: 'no-stdio-connection' };
      try {
        return observeToolResult(await client.call(tool, args), expected, isError);
      } catch {
        return { outcome: 'harness-call-failed' };
      }
    }

    await run({ forum, check, launch, close, call });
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

for (const startupOrder of [['H1', 'H2'], ['H2', 'H1']]) {
  const [first, survivor] = startupOrder;
  await runScenario(`start-${first}-first`, {
    poolFiles: 1, approvals, signedInSessions: 0, startupOrder,
  }, async ({ forum, check, launch, close, call }) => {
    const sessionA = { [first]: 'session-1', [survivor]: 'session-2' };
    const sessionB = 'session-3';
    const read = (harness, account, expected = balance(account)) =>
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

    async function overlap(firstActor, secondAmount, changeWallet = false) {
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

report.verdict = report.scenarios.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #18 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
