import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { replays } from './qualification-cases.mjs';

const output = 'artifacts/v1-qualification.json';
const pinned = {
  version: '0.1.2',
  integrity: 'sha512-NAxcFjhOwo83q1jWG06BUrlw0noAjqDmiCfWztxZki/VVYRxesWQkeg3b492bBXdteUpOXT298AjDIXSRStAbg==',
  bundleSha256: 'fc570ead091a87681b85be766a2ba483500d8d163c4978af547a580a7d428754',
};
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:TSDM_|GIT_|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$)/.test(key)));
const git = (...args) => execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const report = { schema: 1, verdict: 'unqualified', candidate: null, sdk: null, failures: [], journeys: replays.map(([ticket, , journey, cases]) => ({
  ticket, journey, fixture: null, cases: cases.map((selector) => ({ id: `${ticket}/${selector}`, verdict: 'not_run' })),
})) };

async function save() {
  const temporary = `${output}.${process.pid}.tmp`;
  await mkdir('artifacts', { recursive: true });
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, output);
}

// Keep diagnostics inside the supervising process, including syntax and assertion failures.
function run(command, args, timeout = 90_000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let quiet = true;
    let overflow = false;
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group has exited. */ }
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length <= 8192) stdout += chunk;
      else overflow = true;
    });
    child.stderr.on('data', () => { quiet = false; });
    child.once('error', () => { quiet = false; });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, quiet: quiet && !overflow });
    });
  });
}

const blockedKey = /^(?:password|cookie|cookies|set-cookie|authorization|headers|identifier|formhash|base64|destination|privateKey|token|raw)$/i;
const publicIds = new Set(['fid', 'tid', 'pid', 'ptid', 'page', 'searchid']);
const publicValues = { mod: ['forumdisplay', 'viewthread', 'redirect', 'forum'], goto: ['findpost'], orderby: ['lastpost'],
  ascdesc: ['desc'], searchsubmit: ['yes'] };
function privacySafe(value, ticket) {
  if (typeof value === 'string') {
    if (/\b(?:bearer\s+[A-Za-z0-9]|(?:token|password|formhash)=)|(?:^|\s)\/(?:private\/tmp|tmp|Users|home)\//i.test(value)) return false;
    if (!value.includes('://')) return true;
    try {
      const url = new URL(value);
      return url.origin === 'https://fictional-forum.invalid' && !url.username && !url.password && !url.hash &&
        ['/forum.php', '/search.php'].includes(url.pathname) && [...url.searchParams].every(([name, value]) =>
          publicIds.has(name) ? /^[1-9]\d*$/.test(value) : Object.hasOwn(publicValues, name) && publicValues[name].includes(value));
    } catch { return false; }
  }
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, nested]) => !blockedKey.test(key) &&
    !(ticket === 25 && ['body', 'preview'].includes(key)) && privacySafe(nested, ticket));
}

async function fixtureIdentity(result, revision, fixtureName, script) {
  if (result?.candidate?.revision !== revision.commit || result.candidate.dirty !== revision.dirty ||
      result.sdk?.version !== pinned.version || result.sdk?.integrity !== pinned.integrity || !result.fixture) return null;
  const { fixture } = result;
  const declared = fixture.files ?? (fixtureName ? { [fixtureName]: fixture.sha256,
    ...(fixture.sharedForumSha256 && { 'forum.mjs': fixture.sharedForumSha256 }),
    ...(fixture.harnessSha256 && { 'harness.mjs': fixture.harnessSha256 }),
    ...(fixture.discoverySha256 && { 'discovery-forum.mjs': fixture.discoverySha256 }),
  } : fixture.sha256);
  if (!declared || typeof declared !== 'object' || Object.keys(declared).length === 0) return null;
  const files = {};
  for (const [name, expected] of Object.entries(declared)) {
    if (!/^[\w-]+\.mjs$/.test(name)) return null;
    const actual = await sha(`tests/e2e/${name}`);
    if (actual !== expected) return null;
    files[name] = actual;
  }
  const dependencies = ['forum.mjs', 'harness.mjs', script];
  if (script === 'replay-22.mjs' || script === 'replay-23.mjs') dependencies.push('send-interruption.mjs');
  for (const name of dependencies) files[name] ??= await sha(`tests/e2e/${name}`);
  return { files, reportedState: fixture };
}

function select(result, selector) {
  const [scenarioId, caseId, harness] = selector.split('/');
  const scenarios = result.scenarios?.filter(({ id }) => id === scenarioId);
  if (scenarios && scenarios.length !== 1) return { matches: [] };
  const scenario = scenarios?.[0];
  const entries = (scenario ?? result).cases;
  const matches = entries?.flatMap((entry, order) =>
    entry.id === (scenario ? caseId : selector) && (!harness || entry.input?.harness === harness) ? [{ entry, order }] : []);
  return { matches, reset: scenario?.reset ?? result.fixture.reset, scenario: scenario?.id ?? null };
}

function operations(trace, ...names) {
  return trace.filter(({ operation }) => names.includes(operation));
}

// Cross-ticket release requirements get assertions independent of the producer's pass flag and expected object.
function criticalEvidence(ticket, id, observed, input, reset) {
  const { counts, orderedRequests: trace, caller, harnessResult } = observed;
  if (ticket === 22 && id.startsWith('MCP-killed')) {
    return counts.replySubmissions === 1 && counts.acceptedReplies === 1 && operations(trace, 'reply-submit').length === 1 &&
      harnessResult?.status === 'unknown' && harnessResult?.receiptReceived === false;
  }
  if (ticket === 22 && (id.startsWith('restart-without') || id.startsWith('read-as-A'))) {
    return counts.replySubmissions === 0 && operations(trace, 'reply-submit').length === 0 && counts.asB === 0;
  }
  if (ticket === 29 && id.startsWith('A-shortfall')) {
    const stopped = caller?.H1Shortfall?.data;
    const count = caller?.AStopCounts;
    const buyer = caller?.H1AuthorizedBuyer?.data;
    if (!stopped || !count || !buyer || !Number.isSafeInteger(count.total) || count.total <= 0 || count.total >= trace.length) return false;
    const after = trace.slice(count.total);
    return stopped.account === 'A' && stopped.quote?.price === 10 && stopped.quote.credit === 'tsb' &&
      stopped.effectiveCap?.amount === 10 && stopped.spendableTsb === 3 && stopped.shortfallTsb === 7 &&
      ['payments', 'withdrawals', 'transfers', 'asB'].every((field) => count[field] === 0) &&
      trace.slice(0, count.total).every(({ actor, operation }) => actor !== 'B' && !['payment', 'withdraw', 'transfer'].includes(operation)) &&
      input.H1AuthorizedBuyer?.account === 'B' && buyer.account === 'B' && buyer.threadId === stopped.threadId && buyer.postId === stopped.postId &&
      buyer.verifiedAccess === true && operations(after, 'payment').length === 1 && operations(after, 'payment')[0].actor === 'B' &&
      operations(after, 'paid-thread').some(({ actor, access, postId }) => actor === 'B' && access === true && postId === buyer.postId) &&
      operations(after, 'paid-thread').some(({ actor, access, postId }) => actor === 'A' && access === false && postId === buyer.postId) &&
      caller.H1ReadB?.data?.status === 'already_accessible' && caller.H1ReadA?.data?.status === 'insufficient_funds';
  }
  if (ticket === 29 && id.startsWith('queued-A')) {
    const first = caller?.H1?.data;
    const other = caller?.H2Other?.data;
    return counts.payments === 1 && first?.effectiveCap?.source === 'one_time' && first.effectiveCap.amount === 12 &&
      caller.H2Queued?.data?.status === 'already_accessible' && other && other.threadId !== first.threadId &&
      other.effectiveCap?.source === 'saved_default' && other.effectiveCap.amount === 10;
  }
  if (ticket === 29 && id.startsWith('A-purchase')) {
    return caller?.bFinishedBeforeRelease === true && isDeepStrictEqual(
      operations(trace, 'payment', 'check-in-submit').map(({ operation, actor }) => [operation, actor]),
      [['payment', 'A'], ['check-in-submit', 'B'], ['check-in-submit', 'A']]);
  }
  if (ticket === 29 && id.startsWith('lost-payment')) {
    return counts.payments === 1 && caller?.H1Restart?.payments === 0 && caller.H1Original?.data?.paymentAcknowledgement === 'unknown' &&
      caller.H1Original?.data?.actualDebitTsb === null;
  }
  if (ticket === 30 && id.startsWith('competing-harnesses')) {
    return counts.payments === 1 && caller?.H1?.data?.acknowledgement === 'acknowledged' && caller.H2?.data?.status === 'already_accessible';
  }
  if (ticket === 31) {
    return counts.chargeRequests === 0 && counts.externalFetches === 0 && counts.forwardedCredentials === 0 &&
      counts.forwardedReferer === 0 && caller?.privateMatch === true &&
      (id !== 'complete-binary-file-reaches-original-harness' || isDeepStrictEqual(caller.received, reset.fileEvidence));
  }
  if (ticket === 32) {
    const purchase = caller?.purchase?.data;
    const delivery = caller?.delivery;
    return counts.payments === 1 && counts.downloads === 1 && counts.downloadCharges === 0 &&
      purchase?.acknowledgement === 'acknowledged' && purchase.access === 'verified' && purchase.debit === 'unverified' &&
      delivery?.data?.attachmentId === purchase.attachmentId && delivery.data.threadId === purchase.threadId &&
      delivery.data.delivered === true && delivery.received?.byteCount > 0 && /^[a-f0-9]{64}$/.test(delivery.received.sha256) &&
      isDeepStrictEqual(delivery.received, reset.fileEvidence);
  }
  return true;
}

function verifyCase(ticket, selector, entry, reset) {
  const { expected, observed, input } = entry;
  const trace = observed?.orderedRequests;
  const counts = observed?.counts;
  const actual = observed?.harnessResult ?? observed?.caller ?? observed?.result ?? observed?.connected;
  return reset && input && expected && Array.isArray(trace) && counts && counts.total === trace.length &&
    counts.unexpected === 0 && Object.values(counts).every((count) => Number.isSafeInteger(count) && count >= 0) &&
    trace.every(({ actor, operation, method }) => typeof actor === 'string' && typeof operation === 'string' && ['GET', 'POST'].includes(method)) &&
    actual !== undefined && actual !== null && criticalEvidence(ticket, selector, observed, input, reset) &&
    entry.verdict === 'pass' && isDeepStrictEqual(expected, observed);
}

async function runReplay([ticket, fixtureName, , selectors], journey) {
  const script = ticket === 17 ? 'replay.mjs' : `replay-${ticket}.mjs`;
  const path = `artifacts/ticket-${ticket}.json`;
  await rm(path, { force: true });
  const child = await run(process.execPath, [`tests/e2e/${script}`]);
  let result;
  try { result = await json(path); } catch { /* A failed or skipped replay can leave no readable artifact. */ }
  if (!result) {
    await rm(path, { force: true });
    journey.failure = 'missing_evidence';
    return;
  }
  const summary = `Ticket #${ticket} replay ${result.verdict}. Evidence written to ${path}.\n`;
  const needsPrivateComparison = ticket === 25 || ticket === 31;
  if (!child.quiet || child.stdout !== summary || !privacySafe(result, ticket) || result?.failureOutputSafe === false ||
      result.privacyVerified === false || result.unsafeCallerResult || result.unsafeReceipt ||
      (needsPrivateComparison && (result.privacyVerified !== true || result.failureOutputSafe !== true)) ||
      result?.scenarios?.some(({ privacyVerified }) => privacyVerified === false)) {
    await rm(path, { force: true });
    journey.failure = 'privacy_or_output_check_failed';
    return;
  }
  if (result.ticket !== ticket) {
    journey.failure = 'wrong_replay_identity';
    return;
  }
  const fixture = await fixtureIdentity(result, report.candidate, fixtureName, script);
  if (!fixture) {
    journey.failure = 'candidate_sdk_or_fixture_identity_mismatch';
    return;
  }
  journey.fixture = fixture;
  if (child.code !== 0 || result.verdict !== 'pass') journey.failure = 'replay_failed';
  for (const [i, selector] of selectors.entries()) {
    const item = journey.cases[i];
    const { matches, reset, scenario } = select(result, selector);
    if (matches?.length !== 1) {
      item.verdict = matches?.length > 1 ? 'duplicate' : 'missing';
      continue;
    }
    const { entry, order } = matches[0];
    item.replayOrder = { scenario, index: order };
    const { id, verdict, ...evidence } = entry;
    item.fixtureReset = entry.reset ?? reset ?? null;
    item.evidence = { ...evidence, faultPoint: evidence.faultPoint ?? evidence.input?.faultPoint ?? null };
    item.verdict = ['skip', 'skipped', 'not_run'].includes(verdict) ? 'skipped'
      : verifyCase(ticket, selector, entry, item.fixtureReset) ? 'pass' : 'fail';
  }
}

await save();
try {
  report.candidate = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), dirty: Boolean(git('status', '--porcelain')) };
  if (report.candidate.dirty) report.failures.push('dirty_checkout');
  const installed = await run('npm', ['ci', '--engine-strict', '--ignore-scripts', '--no-audit', '--no-fund', '--logs-max=0'], 180_000);
  if (installed.code !== 0) {
    report.failures.push('dependency_install_failed');
  } else {
    const lock = await json('package-lock.json');
    report.sdk = { version: (await json('node_modules/tsdm-sdk/package.json')).version,
      integrity: lock.packages['node_modules/tsdm-sdk'].integrity, bundleSha256: await sha('node_modules/tsdm-sdk/index.js') };
    if (!isDeepStrictEqual(report.sdk, pinned)) report.failures.push('installed_sdk_identity_mismatch');
    else for (const [index, replay] of replays.entries()) {
      const journey = report.journeys[index];
      try { await runReplay(replay, journey); } catch { journey.failure = 'evidence_unverifiable'; }
      await save();
    }
  }
  if (git('rev-parse', 'HEAD') !== report.candidate.commit || Boolean(git('status', '--porcelain')) !== report.candidate.dirty) {
    report.failures.push('candidate_changed_during_replay');
  }
  if (!report.failures.length && report.journeys.every(({ failure, cases }) => !failure && cases.every(({ verdict }) => verdict === 'pass'))) {
    report.verdict = 'qualified';
  }
} catch { report.failures.push('qualification_runner_failed'); }
await save();
console.log(`v1 ${report.verdict}. Evidence written to ${output}.`);
process.exitCode = report.verdict === 'qualified' ? 0 : 1;
