import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedEvidence, privacySafe, writeReplayEvidence } from './replay-evidence.mts';
import type { ReplayCase, ReplayStructure, Observation } from './qualification-schema.mts';
import { replays, type ReplaySpec } from './qualification-cases.mts';

type Facts = Record<string, unknown>;
type CaseVerdict = 'not_run' | 'missing' | 'duplicate' | 'skipped' | 'pass' | 'fail';
type Archive = { filename: string; sha256: string };
type Revision = { commit: string; tree: string; dirty: boolean; archive?: Archive };
type FixtureIdentity = { files: Record<string, string>; reportedState: Facts };
type CaseResult = { id: string; verdict: CaseVerdict; failure?: 'replay_reported_case_failure';
  replayOrder?: { scenario: string | null; index: number }; fixtureReset?: unknown; evidence?: Facts };
type JourneyFailure = 'missing_or_invalid_evidence' | 'privacy_or_output_check_failed' | 'wrong_replay_identity' |
  'candidate_sdk_or_fixture_identity_mismatch' | 'invalid_replay_structure' | 'replay_failed' | 'case_inventory_mismatch' | 'evidence_unverifiable';
type JourneyResult = { ticket: number; journey: string; fixture: FixtureIdentity | null; cases: CaseResult[]; failure?: JourneyFailure };
type QualificationFailure = 'dirty_checkout' | 'dependency_install_failed' | 'checkout_generated_check_failed' |
  'archive_install_or_identity_failed' | 'installed_sdk_identity_mismatch' | 'archive_changed_during_replay' |
  'candidate_changed_during_replay' | 'qualification_runner_failed';
type SdkIdentity = { version: string; resolved: string; integrity: string; bundleSha256: string;
  packageSha256: string; releaseArchiveSha256?: string };
type Qualification = { schema: 1; verdict: 'unqualified' | 'qualified'; candidate: Revision | null;
  sdk: SdkIdentity | null; failures: QualificationFailure[]; journeys: JourneyResult[] };

// Runtime import is deferred until the qualifier installs dependencies in a clean checkout.
type Schemas = typeof import('./qualification-schema.mts');
const sha256Pattern = /^[a-f0-9]{64}$/;

const output = 'artifacts/v1-qualification.json';
const [archiveArg, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length) throw new Error('Usage: npm run qualify:v1 -- [archive.tgz]');

const pinned = {
  version: '0.2.0',
  resolved: 'https://github.com/Benson-mk/tsdm-sdk/releases/download/v0.2.0/tsdm-sdk-0.2.0.tgz',
  integrity: 'sha512-sNbxKTcEWjVh7xf1vopwptiA/LZpitG47dvIV9LlxK1BOr0TokQegSXISY+k9BSgYAib63sGxMTvQX6KtjMW+Q==',
  bundleSha256: 'e992569c0cfeb02c4934f5814a7b4a06f08ebd6388666358b3be2ac8bee93faf',
  packageSha256: '9ff22f2cfd19dc6c73efa41f40a527011fee5202f30ccf732a1f44f8b06e653c',
};
const sdkReleaseArchiveSha256 = '24683c7da024c70d102386a10bb577ffa43e5d3f4a4bd7fd9e82e5fdd406c679';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:TSDM_|GIT_|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$)/.test(key)));
const git = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
const report: Qualification = { schema: 1, verdict: 'unqualified', candidate: null, sdk: null, failures: [], journeys: replays.map(([ticket, , journey, cases]) => ({
  ticket, journey, fixture: null, cases: cases.map((selector) => ({ id: `${ticket}/${selector}`, verdict: 'not_run' })),
})) };

async function save() {
  const temporary = `${output}.${process.pid}.tmp`;
  await mkdir('artifacts', { recursive: true });
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, output);
}

// Keep diagnostics inside the supervising process, including syntax and assertion failures.
type ChildResult = { code: number | null; stdout: string; quiet: boolean };
function run(command: string, args: string[], { cwd, timeout = 90_000 }: { cwd?: string; timeout?: number } = {}) {
  return new Promise<ChildResult>((resolve) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let quiet = true;
    let overflow = false;
    const timer = setTimeout(() => {
      try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group has exited. */ }
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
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

async function installCandidate(archive: string, directory: string, candidate: Revision, schemas: Schemas) {
  const packageMetadata = schemas.packageSchema.parse(await json('package.json'));
  const filename = `tsdm-mcp-${packageMetadata.version}.tgz`;
  if (basename(archive) !== filename) throw new Error('Unexpected candidate filename');
  candidate.archive = { filename, sha256: await sha(archive) };
  await writeFile(join(directory, 'package.json'), '{"private":true}\n');
  const install = await run('npm', ['install', '--offline', ...installFlags, '--save-exact', archive],
    { cwd: directory, timeout: 180_000 });
  if (install.code !== 0) throw new Error('Clean archive installation failed');
  const modules = join(directory, 'node_modules');
  const root = join(modules, 'tsdm-mcp');
  const metadata = schemas.packageSchema.parse(await json(join(root, 'package.json')));
  const launcher = join(modules, '.bin', 'tsdm-mcp');
  if (metadata.name !== packageMetadata.name || metadata.version !== packageMetadata.version ||
      metadata.bin?.['tsdm-mcp'] !== 'src/stdio.mjs' || !(await stat(launcher)).isFile()) {
    throw new Error('Installed launcher or package identity mismatch');
  }
  await verifyArchiveServer(root);
  env.TSDM_QUALIFICATION_LAUNCHER = launcher;
  return join(root, 'node_modules', 'tsdm-sdk');
}

async function files(directory: string) {
  return (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
}

// Bind the installed server bytes to the clean checkout after checking its generated runtime files.
async function verifyArchiveServer(packageRoot: string) {
  const installed = join(packageRoot, 'src');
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

function isRecord(value: unknown): value is Facts {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function hasFacts(value: unknown): value is Facts {
  return isRecord(value) && Object.keys(value).length > 0;
}
function fact(value: unknown, ...path: string[]): unknown {
  for (const key of path) value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  return value;
}

const inputFiles = new Set((await readdir(new URL('.', import.meta.url), { withFileTypes: true }))
  .filter(entry => entry.isFile() && /^[\w-]+\.m[jt]s$/.test(entry.name)).map(entry => entry.name));

function replayInput(name: string): string {
  const stem = name.replace(/\.m[jt]s$/, '');
  if (!/^[\w-]+$/.test(stem)) throw new Error('Invalid qualification input name');
  const matches = ['.mjs', '.mts'].map((suffix) => stem + suffix).filter((file) => inputFiles.has(file));
  if (matches.length !== 1) throw new Error('Missing or ambiguous qualification input');
  return matches[0];
}

const fixtureFiles: Readonly<Partial<Record<number, readonly string[]>>> = {
  18: ['forum', 'harness'], 19: ['forum', 'harness', 'sign-in-forum'],
  20: ['replay-20', 'qualification-schema'], 21: ['replay-21', 'discovery-forum', 'qualification-schema'],
  26: ['replay-26', 'forum', 'harness'], 27: ['replay-27', 'forum', 'harness', 'seller-forum'],
  29: ['paid-thread-forum', 'check-in-forum'],
  30: ['replay-30', 'qualification-schema'],
  31: ['forum', 'harness', 'replay-31', 'replay-evidence'],
  32: ['forum', 'harness', 'seller-forum', 'delivery-forum', 'replay-32', 'replay-evidence'],
};
const replayDependencies: Readonly<Partial<Record<number, readonly string[]>>> = {
  19: ['replay-evidence'], 22: ['send-interruption'], 23: ['send-interruption'],
  25: ['replay-evidence'],
};

type InputHashes = ReadonlyMap<string, string>;
async function fixtureIdentity(
  result: Facts, revision: Revision, ticket: number, fixtureName: string | null, script: string, inputHashes: InputHashes,
): Promise<FixtureIdentity | null> {
  if (fact(result, 'candidate', 'revision') !== revision.commit || fact(result, 'candidate', 'dirty') !== revision.dirty ||
      fact(result, 'sdk', 'version') !== pinned.version || fact(result, 'sdk', 'integrity') !== pinned.integrity || !hasFacts(result.fixture)) return null;
  const { fixture } = result;
  const authoringReplay = ticket >= 22 && ticket <= 25;
  const interruptedSend = ticket === 22 || ticket === 23;
  let declared = fixture.files ?? fixture.sha256;
  if (fixture.files == null && fixtureName) {
    const legacy: Facts = { [replayInput(fixtureName)]: fixture.sha256 };
    if (authoringReplay) legacy[script] = fixture.replaySha256;
    if (interruptedSend) legacy[replayInput('send-interruption')] = fixture.interruptionSha256;
    for (const [stem, hash] of Object.entries({ forum: fixture.sharedForumSha256, harness: fixture.harnessSha256,
      'discovery-forum': fixture.discoverySha256, 'seller-forum': fixture.sellerSha256 })) {
      if (hash !== undefined) legacy[replayInput(stem)] = hash;
    }
    declared = legacy;
  }
  const required = [...(fixtureName ? [fixtureName] : []), ...(fixtureFiles[ticket] ?? []),
    ...(authoringReplay ? [script] : []), ...(interruptedSend ? ['send-interruption'] : [])].map(replayInput);
  if (!hasFacts(declared) || required.some((name) => !Object.hasOwn(declared, name))) return null;
  const files: Record<string, string> = {};
  for (const [name, expected] of Object.entries(declared)) {
    if (!/^[\w-]+\.m[jt]s$/.test(name) || replayInput(name) !== name || typeof expected !== 'string' ||
        !sha256Pattern.test(expected) || inputHashes.get(name) !== expected || await sha(`tests/e2e/${name}`) !== expected) return null;
    files[name] = expected;
  }
  for (const name of ['forum', 'harness', script, ...(replayDependencies[ticket] ?? [])].map(replayInput)) {
    if (Object.hasOwn(files, name)) continue;
    const before = inputHashes.get(name);
    if (before === undefined || await sha(`tests/e2e/${name}`) !== before) return null;
    files[name] = before;
  }
  return { files, reportedState: fixture };
}

function select(structure: ReplayStructure, selector: string, fixtureReset: unknown) {
  const [scenarioId, caseId, harness] = selector.split('/');
  const scenarios = structure.scenarios?.filter(({ id }) => id === scenarioId);
  if (scenarios && scenarios.length !== 1) return { matches: [] };
  const scenario = scenarios?.[0];
  const entries = scenario?.cases ?? structure.cases;
  const matches = entries?.flatMap((entry, order) =>
    entry.id === (scenario ? caseId : selector) && (!harness || fact(entry.input, 'harness') === harness) ? [{ entry, order }] : []);
  return { matches, reset: scenario?.reset ?? fixtureReset, scenario: scenario?.id ?? null };
}

function operations(trace: Observation['orderedRequests'], ...names: string[]) {
  return trace.filter(({ operation }) => names.includes(operation));
}

// Cross-ticket release requirements get assertions independent of the producer's pass flag and expected object.
function criticalEvidence(ticket: number, id: string, observed: Observation, input: Facts, reset: Facts): boolean {
  const { counts, orderedRequests: trace, caller, harnessResult, result } = observed;
  if (id === 'private-canary-is-rejected-before-source-report-write') {
    return counts.total === 0 && input.injectedFictionalCanary === true && fact(caller, 'retained') === true &&
      fact(caller, 'contained') === true && fact(caller, 'exitedWithFailure') === true;
  }
  if (ticket === 18 && id.includes('/overlap-')) {
    const sameAccount = id.endsWith('/overlap-same-account');
    const [first, second] = operations(trace, 'balance');
    const firstActor = sameAccount ? 'A' : 'B';
    const order = reset.startupOrder;
    if (!Array.isArray(order) || order.length !== 2) return false;
    const [firstHarness, secondHarness]: unknown[] = order;
    return (firstHarness === 'H1' || firstHarness === 'H2') && (secondHarness === 'H1' || secondHarness === 'H2') &&
      id.startsWith(`start-${firstHarness}-first/`) &&
      counts.balance === 2 && first?.actor === firstActor && second?.actor === 'A' &&
      typeof first.session === 'string' && typeof second.session === 'string' && first.session !== second.session &&
      typeof first.spendableTsb === 'number' && typeof second.spendableTsb === 'number' &&
      fact(result, 'heldRequest', 'session') === first.session && fact(result, 'heldRequest', 'actor') === firstActor &&
      fact(result, 'heldRequest', 'spendableTsb') === first.spendableTsb && fact(result, 'H1', 'data', 'amount') === first.spendableTsb &&
      fact(result, 'H2', 'data', 'amount') === second.spendableTsb && (!sameAccount || (first.spendableTsb === 3 && second.spendableTsb === 4));
  }
  if (ticket === 26 && id.startsWith('two-harnesses')) {
    return fact(harnessResult, 'contentionObservedBeforeRelease') === true && fact(harnessResult, 'bFinishedBeforeAReleased') === true &&
      isDeepStrictEqual(operations(trace, 'check-in-submit').map(({ actor, outcome }) => [actor, outcome]), [['A', 'held'], ['B', 'acknowledged']]);
  }
  if (ticket === 26 && id === 'MCP-dies-while-forum-still-processing') {
    return counts.checkIns === 1 && operations(trace, 'check-in-submit')[0]?.actor === 'A' &&
      fact(harnessResult, 'status') === 'unknown' && fact(harnessResult, 'receiptReceived') === false;
  }
  if (ticket === 26 && ['restart-with-zero-automatic-credit-requests', 'pending-remote-effect-blocks-competing-A-submission',
    'restart-can-inspect-before-forum-settles', 'reconcile-under-original-account-without-resending',
    'subsequent-deliberate-check-finds-prior-attendance', 'legacy-attendance-marker-reconciles-without-submitting',
    'closed-window-stops-before-submission', 'malformed-attendance-marker-blocks-dispatch'].includes(id)) {
    return counts.checkIns === 0 && counts.packetSubmissions === 0 && operations(trace, 'check-in-submit', 'packet-submit').length === 0;
  }
  if (ticket === 27 && id.startsWith('daily-claim-then-queued')) {
    return fact(harnessResult, 'contentionObservedBeforeRelease') === true && counts.claims === 1 &&
      isDeepStrictEqual(operations(trace, 'daily-offer').map(({ available }) => available), [true, false]);
  }
  const pendingAward = id.includes('pending-award') || id.startsWith('same-thread-different-award');
  if (ticket === 27 && (pendingAward || ['reply-gated-packet-does-not-post', 'restart-does-not-claim-again',
    'fresh-thread-inspection-observes-prior-claim', 'deliberate-thread-retry-after-restart-does-not-submit',
    'B-has-its-own-unclaimed-state', 'unknown-award-does-not-dispatch-again'].includes(id))) {
    const noDispatch = counts.claims === 0 && counts.sellerPayments === 0 && counts.checkIns === 0 && counts.publicReplies === 0 &&
      operations(trace, 'daily-submit', 'thread-submit', 'award-submit', 'seller-payment', 'check-in-submit', 'reply-submit').length === 0;
    if (!pendingAward) return noDispatch;
    const data = fact(harnessResult, 'data');
    return noDispatch && typeof input.threadId === 'string' && fact(data, 'threadId') === input.threadId &&
      (typeof input.attachmentId === 'string' ? fact(data, 'attachmentId') === input.attachmentId
        : typeof input.path === 'string' && fact(data, 'path') === input.path);
  }
  if (ticket === 22 && id.startsWith('MCP-killed')) {
    return counts.replySubmissions === 1 && counts.acceptedReplies === 1 && operations(trace, 'reply-submit').length === 1 &&
      fact(harnessResult, 'status') === 'unknown' && fact(harnessResult, 'receiptReceived') === false;
  }
  if (ticket === 22 && (id.startsWith('restart-without') || id.startsWith('read-as-A'))) {
    return counts.replySubmissions === 0 && operations(trace, 'reply-submit').length === 0 && counts.asB === 0;
  }
  if (ticket === 28 && (id.includes('alias-caps') || id.startsWith('canonical-cap-after'))) {
    const data = fact(caller, 'data');
    const cap = fact(data, 'effectiveCap');
    const aliases = fact(observed.state, 'aliasCaps');
    const canonical = id.startsWith('canonical-cap-after');
    const uid = fact(reset, 'aliasHarness', 'uid');
    return counts.payments === 0 && typeof input.account === 'string' && fact(data, 'account') === input.account &&
      typeof uid === 'string' && fact(data, 'uid') === uid &&
      (canonical ? fact(aliases, 'A') === 13 && fact(aliases, 'Alternate') === 13 && fact(cap, 'source') === 'saved_default' && fact(cap, 'amount') === 13
        : isRecord(aliases) && aliases.A !== aliases.Alternate && fact(data, 'status') === 'cap_configuration_unavailable');
  }
  if (ticket === 29 && id.startsWith('A-shortfall')) {
    const stopped = fact(caller, 'H1Shortfall', 'data');
    const count = fact(caller, 'AStopCounts');
    const buyer = fact(caller, 'H1AuthorizedBuyer', 'data');
    if (!isRecord(stopped) || !isRecord(count) || !isRecord(buyer) || typeof count.total !== 'number' ||
        !Number.isSafeInteger(count.total) || count.total <= 0 || count.total >= trace.length) return false;
    const after = trace.slice(count.total);
    const paid = operations(after, 'payment');
    return stopped.account === 'A' && fact(stopped.quote, 'price') === 10 && fact(stopped.quote, 'credit') === 'tsb' &&
      fact(stopped.effectiveCap, 'amount') === 10 && stopped.spendableTsb === 3 && stopped.shortfallTsb === 7 &&
      ['payments', 'withdrawals', 'transfers', 'asB'].every((field) => count[field] === 0) &&
      trace.slice(0, count.total).every(({ actor, operation }) => actor !== 'B' && !['payment', 'withdraw', 'transfer'].includes(operation)) &&
      fact(input.H1AuthorizedBuyer, 'account') === 'B' && buyer.account === 'B' && typeof buyer.threadId === 'string' &&
      buyer.threadId === stopped.threadId && typeof buyer.postId === 'string' && buyer.postId === stopped.postId &&
      buyer.verifiedAccess === true && paid.length === 1 && paid[0].actor === 'B' &&
      operations(after, 'paid-thread').some(({ actor, access, postId }) => actor === 'B' && access === true && postId === buyer.postId) &&
      operations(after, 'paid-thread').some(({ actor, access, postId }) => actor === 'A' && access === false && postId === buyer.postId) &&
      fact(caller, 'H1ReadB', 'data', 'status') === 'already_accessible' && fact(caller, 'H1ReadA', 'data', 'status') === 'insufficient_funds';
  }
  if (ticket === 29 && id.startsWith('queued-A')) {
    const first = fact(caller, 'H1', 'data');
    const other = fact(caller, 'H2Other', 'data');
    const firstThread = fact(first, 'threadId');
    const otherThread = fact(other, 'threadId');
    return fact(caller, 'contentionObservedBeforeRelease') === true && counts.payments === 1 &&
      fact(first, 'effectiveCap', 'source') === 'one_time' && fact(first, 'effectiveCap', 'amount') === 12 &&
      fact(caller, 'H2Queued', 'data', 'status') === 'already_accessible' &&
      typeof firstThread === 'string' && typeof otherThread === 'string' && otherThread !== firstThread &&
      fact(other, 'effectiveCap', 'source') === 'saved_default' && fact(other, 'effectiveCap', 'amount') === 10;
  }
  if (ticket === 29 && id.startsWith('A-purchase')) {
    return fact(caller, 'contentionObservedBeforeRelease') === true && fact(caller, 'bFinishedBeforeRelease') === true && isDeepStrictEqual(
      operations(trace, 'payment', 'check-in-submit').map(({ operation, actor }) => [operation, actor]),
      [['payment', 'A'], ['check-in-submit', 'B'], ['check-in-submit', 'A']]);
  }
  if (ticket === 29 && id.startsWith('lost-payment')) {
    return counts.payments === 1 && fact(caller, 'H1Restart', 'payments') === 0 &&
      fact(caller, 'H1Original', 'data', 'paymentAcknowledgement') === 'unknown' && fact(caller, 'H1Original', 'data', 'actualDebitTsb') === null;
  }
  if (ticket === 29 && id.startsWith('wire-acknowledgement')) {
    const paid = operations(trace, 'payment');
    if (paid.length !== 1 || typeof paid[0].postId !== 'string') return false;
    const readbacks = trace.slice(trace.indexOf(paid[0]) + 1);
    return paid[0].outcome === 'acknowledged-with-readback-loss' && readbacks.length === 2 &&
      readbacks.every(({ operation, postId }) => operation === 'paid-thread' && postId === paid[0].postId) && readbacks[0].responseLost === true &&
      readbacks[1].access === true && fact(caller, 'data', 'paymentAcknowledgement') === 'unknown' && fact(caller, 'data', 'verifiedAccess') === true &&
      fact(caller, 'data', 'actualDebitTsb') === null;
  }
  if (ticket === 30 && id === 'unacceptable-currency-stops') {
    const [offer] = operations(trace, 'seller-offer');
    return offer?.price === 8 && offer.nativeCredit === '威望' && counts.payments === 0 &&
      fact(caller, 'data', 'terms') === 'unestablished' && fact(caller, 'data', 'quote') === null;
  }
  if (ticket === 30 && id === 'different-attachment-does-not-inherit-pending-purchase-access') {
    return counts.payments === 0 && fact(caller, 'data', 'status') === 'unknown' &&
      typeof input.attachmentId === 'string' && fact(caller, 'data', 'attachmentId') === input.attachmentId &&
      operations(trace, 'seller-offer').some(({ aid }) => aid === input.attachmentId);
  }
  if (ticket === 30 && id.startsWith('competing-harnesses')) {
    return fact(caller, 'contentionObservedBeforeRelease') === true && counts.payments === 1 &&
      fact(caller, 'H1', 'data', 'acknowledgement') === 'acknowledged' && fact(caller, 'H2', 'data', 'status') === 'already_accessible';
  }
  if (ticket === 31) {
    return counts.chargeRequests === 0 && counts.externalFetches === 0 && counts.forwardedCredentials === 0 &&
      counts.forwardedReferer === 0 && fact(caller, 'privateMatch') === true &&
      (id !== 'complete-binary-file-reaches-original-harness' ||
        hasFacts(reset.fileEvidence) && isDeepStrictEqual(fact(caller, 'received'), reset.fileEvidence));
  }
  if (ticket === 32) {
    const purchase = fact(caller, 'purchase', 'data');
    const delivered = fact(caller, 'delivery', 'data');
    const received = fact(caller, 'delivery', 'received');
    const digest = fact(received, 'sha256');
    const byteCount = fact(received, 'byteCount');
    const [payment] = operations(trace, 'seller-payment');
    const [download] = operations(trace, 'purchased-attachment-download');
    const postId = fact(input, 'delivery', 'postId');
    return payment?.actor === 'A' && download?.actor === 'A' &&
      typeof payment.session === 'string' && payment.session.length > 0 && payment.session === download.session &&
      download.sameSession === true && counts.requestsAsB === 0 && typeof postId === 'string' && fact(delivered, 'postId') === postId &&
      counts.payments === 1 && counts.downloads === 1 && counts.downloadCharges === 0 && isRecord(purchase) &&
      purchase.acknowledgement === 'acknowledged' && purchase.access === 'verified' && purchase.debit === 'unverified' &&
      typeof purchase.attachmentId === 'string' && typeof purchase.threadId === 'string' &&
      fact(delivered, 'attachmentId') === purchase.attachmentId && fact(delivered, 'threadId') === purchase.threadId &&
      fact(delivered, 'delivered') === true && typeof byteCount === 'number' && byteCount > 0 &&
      typeof digest === 'string' && sha256Pattern.test(digest) && isDeepStrictEqual(received, reset.fileEvidence);
  }
  return true;
}

function verifyCase(ticket: number, selector: string, entry: ReplayCase, reset: unknown, schemas: Schemas): boolean {
  const { expected, observed, input } = entry;
  if (!hasFacts(reset) || !isRecord(input) || !hasFacts(expected) || entry.verdict !== 'pass' || !isDeepStrictEqual(expected, observed)) return false;
  const parsed = schemas.observationSchema.safeParse(observed);
  if (!parsed.success) return false;
  const { orderedRequests, counts, harnessResult, caller, result, connected } = parsed.data;
  const actual = harnessResult ?? caller ?? result ?? connected;
  return counts.total === orderedRequests.length && counts.unexpected === 0 &&
    (actual === true || hasFacts(actual)) && criticalEvidence(ticket, selector, parsed.data, input, reset);
}

async function runReplay(
  [ticket, fixtureName, , selectors]: ReplaySpec, journey: JourneyResult, revision: Revision, inputHashes: InputHashes, schemas: Schemas,
) {
  const script = replayInput(ticket === 17 ? 'replay' : `replay-${ticket}`);
  const path = `artifacts/ticket-${ticket}.json`;
  await rm(path, { force: true });
  if (await sha(`tests/e2e/${script}`) !== inputHashes.get(script)) throw new Error('Replay input changed before execution');
  const child = await run(process.execPath, [`tests/e2e/${script}`]);
  let result: unknown;
  try { result = await json(path); } catch { /* A failed or skipped replay can leave no readable artifact. */ }
  if (!isRecord(result)) {
    journey.failure = 'missing_or_invalid_evidence';
    await writeReplayEvidence(path, failedEvidence(ticket, journey.failure));
    return;
  }
  const { scenarios, verdict } = result;
  const validVerdict = verdict === 'pass' || verdict === 'fail';
  const summary = validVerdict ? `Ticket #${ticket} replay ${verdict}. Evidence written to ${path}.\n` : undefined;
  const needsPrivateComparison = ticket === 25 || ticket === 31;
  const flags = schemas.privacyFlagsSchema.safeParse(result);
  if (!privacySafe(result, ticket) || !child.quiet || child.stdout !== summary || !flags.success ||
      flags.data.failureOutputSafe === false || flags.data.privacyVerified === false ||
      flags.data.unsafeCallerResult || flags.data.unsafeReceipt ||
      (needsPrivateComparison && (flags.data.privacyVerified !== true || flags.data.failureOutputSafe !== true)) ||
      (ticket === 32 && flags.data.privacyVerified !== true) ||
      (Array.isArray(scenarios) && scenarios.some((scenario: unknown) => {
        const verified = fact(scenario, 'privacyVerified');
        return verified !== undefined && verified !== true;
      }))) {
    journey.failure = 'privacy_or_output_check_failed';
    await writeReplayEvidence(path, failedEvidence(ticket));
    return;
  }
  if (result.ticket !== ticket) {
    journey.failure = 'wrong_replay_identity';
    return;
  }
  const fixture = await fixtureIdentity(result, revision, ticket, fixtureName, script, inputHashes);
  if (!fixture) {
    journey.failure = 'candidate_sdk_or_fixture_identity_mismatch';
    return;
  }
  journey.fixture = fixture;
  if (child.code !== 0 || verdict !== 'pass') journey.failure = 'replay_failed';
  const structure = schemas.replayStructure.safeParse(result);
  if (!structure.success) {
    journey.failure = 'invalid_replay_structure';
    return;
  }
  const count = structure.data.cases?.length ?? structure.data.scenarios?.reduce((total, section) => total + section.cases.length, 0);
  if (new Set(selectors).size !== selectors.length || count !== selectors.length) journey.failure = 'case_inventory_mismatch';
  for (const [i, selector] of selectors.entries()) {
    const item = journey.cases[i];
    const { matches, reset, scenario } = select(structure.data, selector, fixture.reportedState.reset);
    if (matches?.length !== 1) {
      item.verdict = matches && matches.length > 1 ? 'duplicate' : 'missing';
      continue;
    }
    const { entry, order } = matches[0];
    if (entry.failures?.length) item.failure = 'replay_reported_case_failure';
    item.replayOrder = { scenario: scenario ?? null, index: order };
    const { id, verdict, ...evidence } = entry;
    item.fixtureReset = entry.reset ?? reset ?? null;
    item.evidence = { ...evidence, faultPoint: evidence.faultPoint ?? fact(evidence.input, 'faultPoint') ?? null };
    item.verdict = ['skip', 'skipped', 'not_run'].includes(verdict) ? 'skipped'
      : !item.failure && verifyCase(ticket, selector, entry, item.fixtureReset, schemas) ? 'pass' : 'fail';
  }
}

await save();
let directory: string | undefined;
try {
  const revision: Revision = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), dirty: Boolean(git('status', '--porcelain')) };
  report.candidate = revision;
  if (revision.dirty) report.failures.push('dirty_checkout');
  const installed = await run('npm', ['ci', ...installFlags], { timeout: 180_000 });
  if (installed.code !== 0) {
    report.failures.push('dependency_install_failed');
  } else if ((await run('npm', ['run', '--silent', 'check:generated:server'])).code !== 0) {
    report.failures.push('checkout_generated_check_failed');
  } else {
    const schemas = await import('./qualification-schema.mts');
    const lock = schemas.lockSchema.parse(await json('package-lock.json'));
    let sdkRoot = 'node_modules/tsdm-sdk';
    const archive = archiveArg && resolve(archiveArg);
    if (archive) {
      directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-install-'));
      try { sdkRoot = await installCandidate(archive, directory, revision, schemas); }
      catch { report.failures.push('archive_install_or_identity_failed'); }
    }
    if (!report.failures.includes('archive_install_or_identity_failed')) {
      const sdkLock = lock.packages['node_modules/tsdm-sdk'];
      // Hash the sorted [relative path, SHA-256] pairs derived from the published release archive.
      const sdkFiles = await Promise.all((await files(sdkRoot)).map(async (name) => [name, await sha(join(sdkRoot, name))]));
      report.sdk = { version: schemas.sdkSchema.parse(await json(join(sdkRoot, 'package.json'))).version,
        resolved: sdkLock.resolved, integrity: sdkLock.integrity, bundleSha256: await sha(join(sdkRoot, 'index.js')),
        packageSha256: createHash('sha256').update(JSON.stringify(sdkFiles)).digest('hex') };
      if (!isDeepStrictEqual(report.sdk, pinned)) report.failures.push('installed_sdk_identity_mismatch');
      else {
        report.sdk.releaseArchiveSha256 = sdkReleaseArchiveSha256;
        const inputHashes = new Map(await Promise.all([...inputFiles].map(async (name) => [name, await sha(`tests/e2e/${name}`)] as const)));
        for (const [index, replay] of replays.entries()) {
          const journey = report.journeys[index];
          try { await runReplay(replay, journey, revision, inputHashes, schemas); } catch { journey.failure = 'evidence_unverifiable'; }
          await save();
        }
      }
      if (archive && await sha(archive) !== revision.archive?.sha256) {
        report.failures.push('archive_changed_during_replay');
      }
    }
  }
  if (git('rev-parse', 'HEAD') !== revision.commit || Boolean(git('status', '--porcelain')) !== revision.dirty) {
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
