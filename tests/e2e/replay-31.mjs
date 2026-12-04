import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mjs';
import { startHarness, writePrivateJson } from './harness.mjs';
import { attachmentCases, createDeliveryFixture, postId, threadId } from './delivery-forum.mjs';

const path = 'artifacts/ticket-31.json';
if (!process.argv.includes('--capture-child')) {
  await mkdir('artifacts', { recursive: true });
  await rm(path, { force: true });
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--capture-child'], { encoding: 'utf8' });
  let report;
  try { report = JSON.parse(await readFile(path, 'utf8')); } catch { /* No evidence to inspect. */ }
  const outputSafe = child.stdout === `Ticket #31 replay ${report?.verdict}.\n` && child.stderr === '';
  if (report) {
    report.failureOutputSafe = outputSafe;
    if (!outputSafe || child.status !== 0) report.verdict = 'fail';
    await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(`Ticket #31 replay ${report?.verdict ?? 'fail'}. Evidence written to ${path}.`);
  process.exit(report?.verdict === 'pass' ? 0 : 1);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hash = async (file) => sha(await readFile(new URL(file, import.meta.url)));
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const fixture = createDeliveryFixture();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-delivery-'));
const approvals = { H1: ['A', 'B'], H2: ['A'], H3: ['A'] };
const privateResults = { H1: true, H2: true, H3: false };
const fileEvidence = { byteCount: fixture.file.length, sha256: sha(fixture.file) };
const report = { ticket: 31, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./delivery-forum.mjs'), sharedForumSha256: await hash('./forum.mjs'), harnessSha256: await hash('./harness.mjs'),
    reset: { approvals, privateResults, accessibleTo: 'A', signedInSessions: 0, threadId, postId, attachmentCases, fileEvidence } }, cases: [] };
const tool = 'deliver_forum_attachment';
const clients = new Map();
const req = (operation, actor, session = null, facts = {}) => ({ operation, actor, session, method: operation === 'login-submit' ? 'POST' : 'GET', ...facts });
const status = (actor, session = null) => req('status', actor, session, { identity: actor });
const signIn = (session) => [status('guest'), req('login-form', 'guest'), req('login-submit', 'A', session), status('A', session)];
const source = (session) => req('attachment-source', 'A', session, { threadId, postId, ids: Object.keys(attachmentCases) });
const fetchFile = (session, aid) => req('attachment-download', 'A', session, { aid, outcome: attachmentCases[aid] });
const counts = (trace) => ({ total: trace.length, downloads: trace.filter(({ operation }) => operation === 'attachment-download').length,
  chargeRequests: trace.filter(({ operation }) => operation === 'download-charge').length, externalFetches: fixture.externalRequests.length,
  forwardedCredentials: fixture.externalRequests.filter(({ credentials }) => credentials).length,
  forwardedReferer: fixture.externalRequests.filter(({ referer }) => referer).length,
  asB: trace.filter(({ actor }) => actor === 'B').length,
  unexpected: trace.filter(({ operation }) => ['unexpected', 'fixture-error', 'invalid-attachment-source'].includes(operation)).length });
const input = (attachmentId) => ({ account: 'A', threadId, postId, attachmentId });
let forum;
let fallback;
let safePost;
let privateValues = [];

function base(aid, status, acknowledgement = 'not_requested') {
  return { status, account: 'A', uid: '101', threadId, postId, attachmentId: aid, access: 'verified',
    acknowledgement, debit: acknowledgement === 'unknown' ? 'unverified' : 'not_applicable', delivered: status === 'delivered' };
}
async function verifyCall(name, aid, expected, kind, session) {
  const raw = await clients.get(name).call(tool, input(aid));
  const data = raw.structuredContent;
  const { external, file, ...observed } = data ?? {};
  const safeData = { ...observed, ...(observed.postURL && { postURL: observed.postURL === fallback ? safePost : 'wrong-post' }) };
  const expectedRaw = { ...expected, ...(expected.postURL && { postURL: fallback }) };
  const textSafe = isDeepStrictEqual(raw.content, [{ type: 'text', text: JSON.stringify(expectedRaw) }]);
  const allowedKeys = Object.keys(raw).every((key) => ['content', 'structuredContent', 'isError'].includes(key));
  if (!isDeepStrictEqual(observed, expectedRaw) || !textSafe || !allowedKeys ||
      Boolean(raw.isError) !== ['retrieval_incomplete', 'unquoted_download_charge'].includes(expected.status)) return { outcome: 'unexpected-tool-result' };
  let privateMatch = true;
  if (kind === 'file') {
    const received = Buffer.from(file?.base64 ?? '', 'base64');
    privateMatch = file?.encoding === 'base64' && file?.filename === `file-${aid}.bin` && file?.contentType === 'application/octet-stream' &&
      received.length === fileEvidence.byteCount && sha(received) === fileEvidence.sha256;
    safeData.received = { byteCount: received.length, sha256: sha(received) };
  }
  if (kind === 'external') {
    const share = fixture.shares.at(-1);
    privateMatch = share?.session === session && isDeepStrictEqual(external, { destination: share.destination,
      method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'manual' }) &&
      fixture.shares.filter((older) => older.session !== session).every(({ destination }) => !JSON.stringify(raw).includes(destination));
  }
  const safeProjection = JSON.stringify({ ...raw, structuredContent: observed });
  if ([...privateValues, ...fixture.privateValues].some((value) => safeProjection.includes(value)) ||
      (kind !== 'external' && external !== undefined) || (kind !== 'file' && file !== undefined)) privateMatch = false;
  return { outcome: 'tool-result', ...safeData, privateMatch };
}
async function check(id, name, aid, trace, expected, kind, session, faultPoint = null) {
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
  privateValues = [directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const [name, granted] of Object.entries(approvals)) {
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
report.privacyVerified = ![...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(report).includes(value));
report.verdict = report.cases.length === 6 && !report.setupFailure && !report.unexpectedStderr && report.privacyVerified &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #31 replay ${report.verdict}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
