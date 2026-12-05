import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedEvidence, privacySafe, writeReplayEvidence } from './replay-evidence.mjs';
import { replays } from './qualification-cases.mjs';

const output = 'artifacts/v1-qualification.json';
const [archiveArg, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length) throw new Error('Usage: npm run qualify:v1 -- [archive.tgz]');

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
function run(command, args, { cwd, timeout = 90_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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

const installFlags = ['--engine-strict', '--ignore-scripts', '--no-audit', '--no-fund', '--logs-max=0'];

async function installCandidate(archive, directory) {
  const packageMetadata = await json('package.json');
  const filename = `tsdm-mcp-${packageMetadata.version}.tgz`;
  if (basename(archive) !== filename) throw new Error('Unexpected candidate filename');
  report.candidate.archive = { filename, sha256: await sha(archive) };
  await writeFile(join(directory, 'package.json'), '{"private":true}\n');
  const install = await run('npm', ['install', '--offline', ...installFlags, '--save-exact', archive],
    { cwd: directory, timeout: 180_000 });
  if (install.code !== 0) throw new Error('Clean archive installation failed');
  const modules = join(directory, 'node_modules');
  const root = join(modules, 'tsdm-mcp');
  const metadata = await json(join(root, 'package.json'));
  const launcher = join(modules, '.bin', 'tsdm-mcp');
  if (metadata.name !== packageMetadata.name || metadata.version !== packageMetadata.version ||
      metadata.bin?.['tsdm-mcp'] !== 'src/stdio.mjs' || !(await stat(launcher)).isFile()) {
    throw new Error('Installed launcher or package identity mismatch');
  }
  await verifyArchiveServer(root);
  env.TSDM_QUALIFICATION_LAUNCHER = launcher;
  return join(root, 'node_modules', 'tsdm-sdk');
}

// Bind the installed server bytes to the clean checkout after checking its generated runtime files.
async function verifyArchiveServer(packageRoot) {
  const installed = join(packageRoot, 'src');
  const files = async (directory) => (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name))).sort();
  const entries = (await files('src')).filter((name) => name.endsWith('.mjs'));
  if (!isDeepStrictEqual(entries, await files(installed))) {
    throw new Error('Installed server source inventory mismatch');
  }
  for (const name of entries) {
    if (await sha(join(installed, name)) !== await sha(join('src', name))) {
      throw new Error('Installed server source content mismatch');
    }
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasFacts = (value) => isRecord(value) && Object.keys(value).length > 0;
const inputFiles = new Set(await readdir(new URL('.', import.meta.url)));

function replayInput(name) {
  const stem = name.replace(/\.m[jt]s$/, '');
  if (!/^[\w-]+$/.test(stem)) throw new Error('Invalid qualification input name');
  const matches = ['.mjs', '.mts'].map((suffix) => stem + suffix).filter((file) => inputFiles.has(file));
  if (matches.length !== 1) throw new Error('Missing or ambiguous qualification input');
  return matches[0];
}

const fixtureFiles = {
  18: ['forum.mts', 'harness.mts'], 19: ['forum.mts', 'harness.mts', 'sign-in-forum.mts'],
  20: ['replay-20.mts'], 21: ['replay-21.mts', 'discovery-forum.mts'],
  26: ['replay-26', 'forum', 'harness'], 27: ['replay-27', 'forum', 'harness', 'seller-forum'],
  29: ['paid-thread-forum', 'check-in-forum'],
  30: ['replay-30.mts'],
  31: ['forum', 'harness', 'replay-31', 'replay-evidence'],
  32: ['forum', 'harness', 'seller-forum', 'delivery-forum', 'replay-32', 'replay-evidence'],
};
const replayDependencies = {
  19: ['replay-evidence.mjs'], 22: ['send-interruption'], 23: ['send-interruption'],
  25: ['replay-evidence.mjs'],
};

async function fixtureIdentity(result, revision, ticket, fixtureName, script) {
  if (result.candidate?.revision !== revision.commit || result.candidate.dirty !== revision.dirty ||
      result.sdk?.version !== pinned.version || result.sdk?.integrity !== pinned.integrity || !hasFacts(result.fixture)) return null;
  const { fixture } = result;
  const driver = replayInput(script);
  const authoringReplay = ticket >= 22 && ticket <= 25;
  const interruptedSend = ticket === 22 || ticket === 23;
  const declared = fixture.files ?? (fixtureName ? { [replayInput(fixtureName)]: fixture.sha256,
    ...(authoringReplay && { [driver]: fixture.replaySha256 }),
    ...(interruptedSend && { [replayInput('send-interruption')]: fixture.interruptionSha256 }),
    ...(fixture.sharedForumSha256 && { [replayInput('forum')]: fixture.sharedForumSha256 }),
    ...(fixture.harnessSha256 && { [replayInput('harness')]: fixture.harnessSha256 }),
    ...(fixture.discoverySha256 && { [replayInput('discovery-forum')]: fixture.discoverySha256 }),
    ...(fixture.sellerSha256 && { [replayInput('seller-forum')]: fixture.sellerSha256 }),
  } : fixture.sha256);
  const required = [...(fixtureName ? [fixtureName] : []), ...(fixtureFiles[ticket] ?? [])].map(replayInput);
  if (authoringReplay) required.push(driver);
  if (interruptedSend) required.push(replayInput('send-interruption'));
  if (!hasFacts(declared) || required.some((name) => !Object.hasOwn(declared, name))) return null;
  const files = {};
  for (const [name, expected] of Object.entries(declared)) {
    if (!/^[\w-]+\.m[jt]s$/.test(name) || replayInput(name) !== name || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return null;
    const actual = await sha(`tests/e2e/${name}`);
    if (actual !== expected) return null;
    files[name] = actual;
  }
  for (const name of ['forum', 'harness', script, ...(replayDependencies[ticket] ?? [])].map(replayInput)) {
    files[name] ??= await sha(`tests/e2e/${name}`);
  }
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
  const { counts, orderedRequests: trace, caller, harnessResult, result } = observed;
  if (id === 'private-canary-is-rejected-before-source-report-write') {
    return counts.total === 0 && input.injectedFictionalCanary === true && caller?.retained === true &&
      caller.contained === true && caller.exitedWithFailure === true;
  }
  if (ticket === 18 && id.includes('/overlap-')) {
    const sameAccount = id.endsWith('/overlap-same-account');
    const [first, second] = operations(trace, 'balance');
    const firstActor = sameAccount ? 'A' : 'B';
    return Array.isArray(reset.startupOrder) && reset.startupOrder.length === 2 && id.startsWith(`start-${reset.startupOrder[0]}-first/`) &&
      counts.balance === 2 && first?.actor === firstActor && second?.actor === 'A' && first.session !== second.session &&
      result?.heldRequest?.session === first.session && result.heldRequest.actor === firstActor &&
      result.heldRequest.spendableTsb === first.spendableTsb && result.H1?.data?.amount === first.spendableTsb &&
      result.H2?.data?.amount === second.spendableTsb && (!sameAccount || (first.spendableTsb === 3 && second.spendableTsb === 4));
  }
  if (ticket === 26 && id.startsWith('two-harnesses')) {
    return harnessResult?.contentionObservedBeforeRelease === true && harnessResult.bFinishedBeforeAReleased === true &&
      isDeepStrictEqual(operations(trace, 'check-in-submit').map(({ actor, outcome }) => [actor, outcome]), [['A', 'held'], ['B', 'acknowledged']]);
  }
  if (ticket === 26 && id === 'MCP-dies-while-forum-still-processing') {
    return counts.checkIns === 1 && operations(trace, 'check-in-submit')[0]?.actor === 'A' &&
      harnessResult?.status === 'unknown' && harnessResult.receiptReceived === false;
  }
  if (ticket === 26 && ['restart-with-zero-automatic-credit-requests', 'pending-remote-effect-blocks-competing-A-submission',
    'legacy-attendance-marker-reconciles-without-submitting', 'malformed-attendance-marker-blocks-dispatch'].includes(id)) {
    return counts.checkIns === 0 && counts.packetSubmissions === 0;
  }
  if (ticket === 27 && ['restart-does-not-claim-again', 'deliberate-thread-retry-after-restart-does-not-submit'].includes(id)) {
    return counts.claims === 0 && counts.checkIns === 0 && counts.publicReplies === 0;
  }
  if (ticket === 27 && id.startsWith('daily-claim-then-queued')) {
    return harnessResult?.contentionObservedBeforeRelease === true && counts.claims === 1 &&
      isDeepStrictEqual(operations(trace, 'daily-offer').map(({ available }) => available), [true, false]);
  }
  if (ticket === 27 && (id.includes('pending-award') || id.startsWith('same-thread-different-award'))) {
    const data = harnessResult?.data;
    return counts.claims === 0 && counts.sellerPayments === 0 && data?.threadId === input.threadId &&
      (input.attachmentId ? data.attachmentId === input.attachmentId : data.path === input.path);
  }
  if (ticket === 22 && id.startsWith('MCP-killed')) {
    return counts.replySubmissions === 1 && counts.acceptedReplies === 1 && operations(trace, 'reply-submit').length === 1 &&
      harnessResult?.status === 'unknown' && harnessResult?.receiptReceived === false;
  }
  if (ticket === 22 && (id.startsWith('restart-without') || id.startsWith('read-as-A'))) {
    return counts.replySubmissions === 0 && operations(trace, 'reply-submit').length === 0 && counts.asB === 0;
  }
  if (ticket === 28 && (id.includes('alias-caps') || id.startsWith('canonical-cap-after'))) {
    const cap = caller?.data?.effectiveCap;
    const aliases = observed.state?.aliasCaps;
    const canonical = id.startsWith('canonical-cap-after');
    return counts.payments === 0 && caller?.data?.account === input.account && caller.data.uid === reset.aliasHarness?.uid &&
      (canonical ? aliases?.A === 13 && aliases.Alternate === 13 && cap?.source === 'saved_default' && cap.amount === 13
        : aliases && aliases.A !== aliases.Alternate && caller.data.status === 'cap_configuration_unavailable');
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
    return caller?.contentionObservedBeforeRelease === true && counts.payments === 1 && first?.effectiveCap?.source === 'one_time' && first.effectiveCap.amount === 12 &&
      caller.H2Queued?.data?.status === 'already_accessible' && other && other.threadId !== first.threadId &&
      other.effectiveCap?.source === 'saved_default' && other.effectiveCap.amount === 10;
  }
  if (ticket === 29 && id.startsWith('A-purchase')) {
    return caller?.contentionObservedBeforeRelease === true && caller.bFinishedBeforeRelease === true && isDeepStrictEqual(
      operations(trace, 'payment', 'check-in-submit').map(({ operation, actor }) => [operation, actor]),
      [['payment', 'A'], ['check-in-submit', 'B'], ['check-in-submit', 'A']]);
  }
  if (ticket === 29 && id.startsWith('lost-payment')) {
    return counts.payments === 1 && caller?.H1Restart?.payments === 0 && caller.H1Original?.data?.paymentAcknowledgement === 'unknown' &&
      caller.H1Original?.data?.actualDebitTsb === null;
  }
  if (ticket === 29 && id.startsWith('wire-acknowledgement')) {
    const paid = operations(trace, 'payment');
    const readbacks = trace.slice(trace.indexOf(paid[0]) + 1);
    return paid.length === 1 && paid[0].outcome === 'acknowledged-with-readback-loss' && readbacks.length === 2 &&
      readbacks.every(({ operation, postId }) => operation === 'paid-thread' && postId === paid[0].postId) && readbacks[0].responseLost === true &&
      readbacks[1].access === true && caller?.data?.paymentAcknowledgement === 'unknown' && caller.data.verifiedAccess === true &&
      caller.data.actualDebitTsb === null;
  }
  if (ticket === 30 && id === 'unacceptable-currency-stops') {
    const [offer] = operations(trace, 'seller-offer');
    return offer?.price === 8 && offer.nativeCredit === '威望' && counts.payments === 0 &&
      caller?.data?.terms === 'unestablished' && caller.data.quote === null;
  }
  if (ticket === 30 && id === 'different-attachment-does-not-inherit-pending-purchase-access') {
    return counts.payments === 0 && caller?.data?.status === 'unknown' && caller.data.attachmentId === input.attachmentId &&
      operations(trace, 'seller-offer').some(({ aid }) => aid === input.attachmentId);
  }
  if (ticket === 30 && id.startsWith('competing-harnesses')) {
    return caller?.contentionObservedBeforeRelease === true && counts.payments === 1 && caller?.H1?.data?.acknowledgement === 'acknowledged' && caller.H2?.data?.status === 'already_accessible';
  }
  if (ticket === 31) {
    return counts.chargeRequests === 0 && counts.externalFetches === 0 && counts.forwardedCredentials === 0 &&
      counts.forwardedReferer === 0 && caller?.privateMatch === true &&
      (id !== 'complete-binary-file-reaches-original-harness' || isDeepStrictEqual(caller.received, reset.fileEvidence));
  }
  if (ticket === 32) {
    const purchase = caller?.purchase?.data;
    const delivery = caller?.delivery;
    const [payment] = operations(trace, 'seller-payment');
    const [download] = operations(trace, 'purchased-attachment-download');
    return payment?.actor === 'A' && download?.actor === 'A' && Boolean(payment.session) &&
      payment.session === download.session && download.sameSession === true && counts.requestsAsB === 0 &&
      delivery?.data?.postId === input.delivery.postId && counts.payments === 1 && counts.downloads === 1 && counts.downloadCharges === 0 &&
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
  return hasFacts(reset) && isRecord(input) && hasFacts(expected) && hasFacts(observed) && Array.isArray(trace) && hasFacts(counts) && counts.total === trace.length &&
    counts.unexpected === 0 && Object.values(counts).every((count) => Number.isSafeInteger(count) && count >= 0) &&
    trace.every((request) => hasFacts(request) && typeof request.actor === 'string' && request.actor.length > 0 &&
      typeof request.operation === 'string' && request.operation.length > 0 && ['GET', 'POST'].includes(request.method)) &&
    (actual === true || hasFacts(actual)) && criticalEvidence(ticket, selector, observed, input, reset) &&
    entry.verdict === 'pass' && isDeepStrictEqual(expected, observed);
}

async function runReplay([ticket, fixtureName, , selectors], journey) {
  const script = replayInput(ticket === 17 ? 'replay' : `replay-${ticket}`);
  const path = `artifacts/ticket-${ticket}.json`;
  await rm(path, { force: true });
  const child = await run(process.execPath, [`tests/e2e/${script}`]);
  let result;
  try { result = await json(path); } catch { /* A failed or skipped replay can leave no readable artifact. */ }
  if (!isRecord(result)) {
    journey.failure = 'missing_or_invalid_evidence';
    await writeReplayEvidence(path, failedEvidence(ticket, journey.failure));
    return;
  }
  const summary = `Ticket #${ticket} replay ${result.verdict}. Evidence written to ${path}.\n`;
  const needsPrivateComparison = ticket === 25 || ticket === 31;
  const safe = privacySafe(result, ticket);
  const scenarios = result.scenarios;
  if (!safe || !child.quiet || child.stdout !== summary || result.failureOutputSafe === false ||
      result.privacyVerified === false || result.unsafeCallerResult || result.unsafeReceipt ||
      (needsPrivateComparison && (result.privacyVerified !== true || result.failureOutputSafe !== true)) ||
      (ticket === 32 && result.privacyVerified !== true) ||
      (Array.isArray(scenarios) && scenarios.some((scenario) => scenario?.privacyVerified === false))) {
    journey.failure = 'privacy_or_output_check_failed';
    if (!safe) await writeReplayEvidence(path, failedEvidence(ticket));
    return;
  }
  if (result.ticket !== ticket) {
    journey.failure = 'wrong_replay_identity';
    return;
  }
  const fixture = await fixtureIdentity(result, report.candidate, ticket, fixtureName, script);
  if (!fixture) {
    journey.failure = 'candidate_sdk_or_fixture_identity_mismatch';
    return;
  }
  journey.fixture = fixture;
  if (child.code !== 0 || result.verdict !== 'pass') journey.failure = 'replay_failed';
  const sections = scenarios === undefined ? [result] : scenarios;
  if (!Array.isArray(sections) || sections.length === 0 ||
      sections.some((section) => !hasFacts(section) || !Array.isArray(section.cases) || section.cases.length === 0) ||
      (scenarios !== undefined && (result.cases !== undefined || sections.some(({ id, reset }) => typeof id !== 'string' || !hasFacts(reset))))) {
    journey.failure = 'invalid_replay_structure';
    return;
  }
  if (new Set(selectors).size !== selectors.length || sections.flatMap(({ cases }) => cases).length !== selectors.length) {
    journey.failure = 'case_inventory_mismatch';
  }
  for (const [i, selector] of selectors.entries()) {
    const item = journey.cases[i];
    const { matches, reset, scenario } = select(result, selector);
    if (matches?.length !== 1) {
      item.verdict = matches?.length > 1 ? 'duplicate' : 'missing';
      continue;
    }
    const { entry, order } = matches[0];
    if (Array.isArray(entry.failures) && entry.failures.length > 0) item.failure = 'replay_reported_case_failure';
    item.replayOrder = { scenario, index: order };
    const { id, verdict, ...evidence } = entry;
    item.fixtureReset = entry.reset ?? reset ?? null;
    item.evidence = { ...evidence, faultPoint: evidence.faultPoint ?? evidence.input?.faultPoint ?? null };
    item.verdict = ['skip', 'skipped', 'not_run'].includes(verdict) ? 'skipped'
      : !item.failure && verifyCase(ticket, selector, entry, item.fixtureReset) ? 'pass' : 'fail';
  }
}

await save();
let directory;
try {
  report.candidate = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), dirty: Boolean(git('status', '--porcelain')) };
  if (report.candidate.dirty) report.failures.push('dirty_checkout');
  const installed = await run('npm', ['ci', ...installFlags], { timeout: 180_000 });
  if (installed.code !== 0) {
    report.failures.push('dependency_install_failed');
  } else if ((await run('npm', ['run', '--silent', 'check:generated'])).code !== 0) {
    report.failures.push('checkout_generated_check_failed');
  } else {
    const lock = await json('package-lock.json');
    let sdkRoot = 'node_modules/tsdm-sdk';
    const archive = archiveArg && resolve(archiveArg);
    if (archive) {
      directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-install-'));
      try { sdkRoot = await installCandidate(archive, directory); }
      catch { report.failures.push('archive_install_or_identity_failed'); }
    }
    if (!report.failures.includes('archive_install_or_identity_failed')) {
      report.sdk = { version: (await json(join(sdkRoot, 'package.json'))).version,
        integrity: lock.packages['node_modules/tsdm-sdk'].integrity, bundleSha256: await sha(join(sdkRoot, 'index.js')) };
      if (!isDeepStrictEqual(report.sdk, pinned)) report.failures.push('installed_sdk_identity_mismatch');
      else for (const [index, replay] of replays.entries()) {
        const journey = report.journeys[index];
        try { await runReplay(replay, journey); } catch { journey.failure = 'evidence_unverifiable'; }
        await save();
      }
      if (archive && await sha(archive) !== report.candidate.archive.sha256) {
        report.failures.push('archive_changed_during_replay');
      }
    }
  }
  if (git('rev-parse', 'HEAD') !== report.candidate.commit || Boolean(git('status', '--porcelain')) !== report.candidate.dirty) {
    report.failures.push('candidate_changed_during_replay');
  }
  if (!report.failures.length && report.journeys.every(({ failure, cases }) => !failure && cases.every(({ verdict }) => verdict === 'pass'))) {
    report.verdict = 'qualified';
  }
} catch { report.failures.push('qualification_runner_failed'); }
finally {
  if (directory) await rm(directory, { recursive: true, force: true });
}
await save();
console.log(`v1 ${report.verdict}. Evidence written to ${output}.`);
process.exitCode = report.verdict === 'qualified' ? 0 : 1;
