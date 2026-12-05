import { containsPrivateValue, failedEvidence, injectReportCanary, privacySafe, probePrivateReport, writeReplayEvidence } from './replay-evidence.mts';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { startForum, type ForumRequest } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson, type Harness } from './harness.mts';
import { attachmentCases, createDeliveryFixture, postId, returnedFile, structuredFields, threadId, type DeliveryAttachmentId } from './delivery-forum.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };

type HarnessName = 'H1' | 'H2' | 'H3';
type Facts = Record<string, unknown>;
type DeliveryReceipt = ReturnType<typeof base> & { postURL?: string };
type Case = { id: string; harness?: HarnessName; input: Facts; faultPoint?: string | null;
  expected: Observation; observed: Observation; verdict: 'pass' | 'fail' };
type Observation = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof counts>; caller: Facts };
const evidenceEnvelope = z.looseObject({ ticket: z.literal(31), verdict: z.enum(['pass', 'fail']), cases: z.array(z.unknown()).optional() });
const errorStatuses = ['retrieval_incomplete', 'unquoted_download_charge', 'seller_purchase_required', 'access_unverified'];
const threadResult = z.object({ status: z.literal('ok'), thread: z.object({ posts: z.array(z.object({ id: z.string() })) }) });

const faultMode = process.argv.includes('--privacy-fault');
const faultPath = 'artifacts/ticket-31-privacy-fault.json';
const path = faultMode ? faultPath : 'artifacts/ticket-31.json';
if (!process.argv.includes('--capture-child')) {
  await mkdir('artifacts', { recursive: true });
  await rm(path, { force: true });
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--capture-child'], { encoding: 'utf8' });
  let report: z.infer<typeof evidenceEnvelope> | undefined;
  try { report = evidenceEnvelope.parse(JSON.parse(await readFile(path, 'utf8'))); } catch { /* No evidence to inspect. */ }
  const outputSafe = child.stdout === `Ticket #31 replay ${report?.verdict}.\n` && child.stderr === '';
  const probe = await probePrivateReport(fileURLToPath(import.meta.url), faultPath, 31);
  report ??= { ...failedEvidence(31, 'missing_or_invalid_child_evidence'), ticket: 31, verdict: 'fail' };
  report.cases?.push(probe);
  report.failureOutputSafe = outputSafe;
  if (!outputSafe || child.status !== 0 || probe.verdict !== 'pass') report.verdict = 'fail';
  const saved = await writeReplayEvidence(path, report);
  console.log(`Ticket #31 replay ${saved.verdict}. Evidence written to ${path}.`);
  process.exit(saved.verdict === 'pass' ? 0 : 1);
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const hash = async (file: string) => sha(await readFile(new URL(file, import.meta.url)));
const fixture = createDeliveryFixture();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-delivery-'));
const approvals: Record<HarnessName, string[]> = { H1: ['A', 'B'], H2: ['A'], H3: ['A'] };
const privateResults = { H1: true, H2: true, H3: false };
const fileEvidence = { byteCount: fixture.file.length, sha256: sha(fixture.file) };
const initialReport = { ticket: 31, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: Object.fromEntries(await Promise.all(['delivery-forum.mts', 'forum.mts', 'harness.mts', 'replay-31.mts', 'replay-evidence.mts']
    .map(async (name) => [name, await hash(`./${name}`)]))),
    reset: { approvals, privateResults, accessibleTo: 'A', signedInSessions: 0, threadId, postId, attachmentCases, fileEvidence } } };
const report: typeof initialReport & { cases: Case[]; verdict?: string; setupFailure?: string;
  unexpectedStderr?: HarnessName[]; privacyVerified?: boolean; unexpectedDiagnostic?: string } = { ...initialReport, cases: [] };
const tool = 'deliver_forum_attachment';
const clients = new Map<HarnessName, Harness>();
const req = (operation: string, actor: string, session: string | null = null, facts: Facts = {}): ForumRequest => ({ operation, actor, session, method: operation === 'login-submit' ? 'POST' : 'GET', ...facts });
const status = (actor: string, session: string | null = null) => req('status', actor, session, { identity: actor });
const signIn = (session: string) => [status('guest'), req('login-form', 'guest'), req('login-submit', 'A', session), status('A', session)];
const source = (session: string) => req('attachment-source', 'A', session, { threadId, postId, ids: Object.keys(attachmentCases) });
const fetchFile = (session: string, aid: DeliveryAttachmentId) => req('attachment-download', 'A', session, { aid, outcome: attachmentCases[aid] });
const counts = (trace: ForumRequest[]) => ({ total: trace.length, downloads: trace.filter(({ operation }) => operation === 'attachment-download').length,
  chargeRequests: trace.filter(({ operation }) => operation === 'download-charge').length, externalFetches: fixture.externalRequests.length,
  forwardedCredentials: fixture.externalRequests.filter(({ credentials }) => credentials).length,
  forwardedReferer: fixture.externalRequests.filter(({ referer }) => referer).length,
  asB: trace.filter(({ actor }) => actor === 'B').length,
  unexpected: trace.filter(({ operation }) => ['unexpected', 'fixture-error', 'invalid-attachment-source'].includes(operation)).length });
const input = (attachmentId: DeliveryAttachmentId) => ({ account: 'A', threadId, postId, attachmentId });
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let fallback: string;
let safePost: string;
const privateValues = [fixture.file.toString('base64')];

function harness(name: HarnessName) {
  const client = clients.get(name);
  if (!client) throw new Error('Fictional delivery harness is unavailable');
  return client;
}

function base(aid: DeliveryAttachmentId, status: string, acknowledgement = 'not_requested') {
  return { status, account: 'A', uid: '101', threadId, postId, attachmentId: aid, access: 'verified',
    acknowledgement, debit: acknowledgement === 'unknown' ? 'unverified' : 'not_applicable', delivered: status === 'delivered' };
}
async function verifyCall(name: HarnessName, aid: DeliveryAttachmentId, expected: DeliveryReceipt, kind: 'file' | 'external' | 'fallback', session: string) {
  const raw = await harness(name).call(tool, input(aid));
  const data = structuredFields.parse(raw.structuredContent ?? {});
  const { external, file, ...observed } = data;
  const expectedRaw = { ...expected, ...(expected.postURL && { postURL: fallback }) };
  const textSafe = isDeepStrictEqual(raw.content, [{ type: 'text', text: JSON.stringify(expectedRaw) }]);
  const allowedKeys = Object.keys(raw).every((key) => ['content', 'structuredContent', 'isError'].includes(key));
  if (!isDeepStrictEqual(observed, expectedRaw) || !textSafe || !allowedKeys ||
      Boolean(raw.isError) !== errorStatuses.includes(expected.status)) return { outcome: 'unexpected-tool-result' };
  let privateMatch = true;
  let received: typeof fileEvidence | undefined;
  if (kind === 'file') {
    const decoded = returnedFile.safeParse(file);
    if (!decoded.success || decoded.data.filename !== `file-${aid}.bin`) return { outcome: 'missing-or-invalid-private-bytes' };
    const bytes = Buffer.from(decoded.data.base64, 'base64');
    received = { byteCount: bytes.length, sha256: sha(bytes) };
    privateMatch = isDeepStrictEqual(received, fileEvidence);
  }
  if (kind === 'external') {
    const share = fixture.shares.at(-1);
    privateMatch = share?.session === session && isDeepStrictEqual(external, { destination: share.destination,
      method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'manual' }) &&
      fixture.shares.filter((older) => older.session !== session).every(({ destination }) => !JSON.stringify(raw).includes(destination));
  }
  const safeProjection = JSON.stringify({ ...raw, structuredContent: observed });
  if (containsPrivateValue(safeProjection, [...privateValues, ...fixture.privateValues]) ||
      (kind !== 'external' && external !== undefined) || (kind !== 'file' && file !== undefined)) privateMatch = false;
  return { outcome: 'tool-result', ...expected, ...(received && { received }), privateMatch };
}
async function check(id: string, name: HarnessName, aid: DeliveryAttachmentId, trace: ForumRequest[], expected: DeliveryReceipt,
  kind: 'file' | 'external' | 'fallback', session: string, faultPoint: string | null = null) {
  if (!forum) throw new Error('Fictional forum has not started');
  const start = forum.requests.length;
  let caller;
  try { caller = await verifyCall(name, aid, expected, kind, session); } catch { caller = { outcome: 'harness-call-failed' }; }
  const orderedRequests = forum.requests.slice(start);
  const want = { orderedRequests: trace, counts: { ...counts(trace), externalFetches: 0, forwardedCredentials: 0, forwardedReferer: 0 },
    caller: { outcome: 'tool-result', ...expected, ...(kind === 'file' && { received: fileEvidence }), privateMatch: true } };
  const actual = { orderedRequests, counts: counts(orderedRequests), caller };
  report.cases.push({ id, harness: name, input: input(aid), faultPoint, expected: want, observed: actual,
    verdict: isDeepStrictEqual(want, actual) ? 'pass' : 'fail' });
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true });
  await fixture.startStorage(forum.certificate, join(directory, 'fixture.key'));
  fallback = `${forum.origin}/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`;
  safePost = fallback.replace(forum.origin, 'https://fictional-forum.invalid');
  privateValues.push(directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password]));
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const name of ['H1', 'H2', 'H3'] as const) {
    const granted = approvals[name];
    clients.set(name, await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: granted, privateAttachmentResults: privateResults[name] }));
  }
  const s1 = 'session-1';
  const s2 = 'session-2';
  const s3 = 'session-3';
  await check('complete-binary-file-reaches-original-harness', 'H1', '611', [...signIn(s1), source(s1), fetchFile(s1, '611')],
    base('611', 'delivered'), 'file', s1);
  await check('partial-retrieval-keeps-verified-access-and-no-bytes', 'H1', '612', [status('A', s1), source(s1), fetchFile(s1, '612')],
    { ...base('612', 'retrieval_incomplete', 'unknown'), postURL: safePost }, 'fallback', s1, 'forum sends only a 206 partial body');
  await check('unquoted-download-credit-sends-zero-charges', 'H1', '613', [status('A', s1), source(s1), fetchFile(s1, '613')],
    { ...base('613', 'unquoted_download_charge'), postURL: safePost }, 'fallback', s1, 'forum redirects to attachcredit');
  await check('H1-private-result-contains-its-intact-signed-URL', 'H1', '614', [status('A', s1), source(s1), fetchFile(s1, '614')],
    base('614', 'external_handoff'), 'external', s1);
  await check('H2-sharing-A-receives-only-its-own-signed-URL', 'H2', '614', [...signIn(s2), source(s2), fetchFile(s2, '614')],
    base('614', 'external_handoff'), 'external', s2);
  await check('harness-without-private-channel-gets-safe-source-post', 'H3', '615', [...signIn(s3), source(s3), fetchFile(s3, '615')],
    { ...base('615', 'open_source_post'), postURL: safePost }, 'fallback', s3);
  await check('listed-attachment-can-still-require-seller-purchase', 'H1', '616', [status('A', s1), source(s1), fetchFile(s1, '616')],
    { ...base('616', 'seller_purchase_required'), access: 'not-verified', postURL: safePost }, 'fallback', s1);
  await check('listed-attachment-access-can-be-denied-on-retrieval', 'H1', '617', [status('A', s1), source(s1), fetchFile(s1, '617')],
    { ...base('617', 'access_unverified'), access: 'not-verified', postURL: safePost }, 'fallback', s1);
  const start = forum.requests.length;
  const readInput = { account: 'A', url: `/forum.php?mod=viewthread&tid=${threadId}` };
  const bareThread = await harness('H1').call('read_forum_thread', readInput);
  const parsedThread = threadResult.safeParse(bareThread.structuredContent);
  const caller = { exactPost: parsedThread.success && parsedThread.data.thread.posts.some(({ id }) => id === postId),
    inlineLabelPreserved: JSON.stringify(bareThread).includes('inline attachment'),
    privateMatch: !containsPrivateValue(JSON.stringify(bareThread), fixture.privateValues) };
  const requests = forum.requests.slice(start);
  const expectedRequests = [status('A', s1), source(s1)];
  const expected = { orderedRequests: expectedRequests, counts: counts(expectedRequests), caller: { exactPost: true, inlineLabelPreserved: true, privateMatch: true } };
  const observed = { orderedRequests: requests, counts: counts(requests), caller };
  report.cases.push({ id: 'general-thread-result-omits-inline-signed-attachment-url', input: readInput, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  fixture.setNextSourceUid('202');
  const beforeWrongUid = forum.requests.length;
  const wrongUid = { status: 'wrong_account', account: 'A', nextStep: 'check_private_sign_in_setup',
    guidance: 'Configure TSDM_SIGN_IN_DIR as an absolute owner-only directory and restart this harness. Run recover_sign_in explicitly before starting new work.', uid: '101' };
  const wrongTrace = [status('A', s1), { ...source(s1), responseUid: '202' }];
  const wrongReceipt = await harness('H1').call('read_forum_thread', readInput);
  const wrongObserved = forum.requests.slice(beforeWrongUid);
  const wantedWrong = { orderedRequests: wrongTrace, counts: counts(wrongTrace),
    caller: { outcome: 'tool-result', isError: true, data: wrongUid,
      privateMatch: true } };
  const actualWrong = { orderedRequests: wrongObserved, counts: counts(wrongObserved),
    caller: { ...observeToolResult(wrongReceipt, wrongUid, true), privateMatch: !containsPrivateValue(JSON.stringify(wrongReceipt), fixture.privateValues) } };
  report.cases.push({ id: 'wrong-uid-in-thread-response-stops-with-private-guidance', input: readInput,
    expected: wantedWrong, observed: actualWrong, verdict: isDeepStrictEqual(wantedWrong, actualWrong) ? 'pass' : 'fail' });
} catch { report.setupFailure = 'fictional replay failed outside a tool call'; }
finally {
  for (const [name, client] of clients) {
    await client.close();
    if (client.stderrBytes()) (report.unexpectedStderr ??= []).push(name);
  }
  await fixture.closeStorage();
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
if (faultMode) injectReportCanary(report, fixture.privateValues);
const secrets = [...privateValues, ...fixture.privateValues];
report.privacyVerified = privacySafe(report, 31) && !containsPrivateValue(JSON.stringify(report), secrets);
report.verdict = report.cases.length === 10 && !report.setupFailure && !report.unexpectedStderr && report.privacyVerified &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
const saved = await writeReplayEvidence(path, report, secrets);
console.log(`Ticket #31 replay ${saved.verdict}.`);
process.exitCode = saved.verdict === 'pass' ? 0 : 1;
