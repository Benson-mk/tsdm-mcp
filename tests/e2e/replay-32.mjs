import { writeReplayEvidence } from './replay-evidence.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createSellerFixture, threadId } from './seller-forum.mts';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const identity = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim());
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const attachmentId = '511';
const postId = '841';
const file = Buffer.from([0, 81, 163, 255, 1, 238, 39, 11]);
const fileEvidence = { byteCount: file.length, sha256: digest(file) };
const target = { account: 'A', threadId, attachmentId };
const buyInput = { ...target, confirm: true, oneTimeCap: 12 };
const deliverInput = { ...target, postId };
const purchase = { status: 'purchased', account: 'A', uid: '101', threadId, attachmentId,
  quote: { price: 12, credit: 'tsb' }, effectiveCap: { amount: 12, source: 'one_time' }, spendableTsb: 30,
  acknowledgement: 'acknowledged', access: 'verified', debit: 'unverified' };
const delivery = { status: 'delivered', account: 'A', uid: '101', threadId, postId, attachmentId,
  access: 'verified', acknowledgement: 'not_requested', debit: 'not_applicable', delivered: true };
const caller = { purchase: { outcome: 'tool-result', isError: false, data: purchase },
  delivery: { outcome: 'tool-result', isError: false, data: delivery, received: fileEvidence } };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-v1-seller-delivery-'));
const seller = createSellerFixture();
const approvals = { H1: ['A', 'B'] };
const reset = { accounts: { A: '101', B: '202' }, approvals, defaultCapA: 10, signedInSessions: 0,
  threadId, postId, attachmentId, fileEvidence, ...seller.snapshot() };
const req = (operation, actor, facts = {}, session = 'session-1') => ({ operation, actor,
  method: ['login-submit', 'seller-payment'].includes(operation) ? 'POST' : 'GET', ...facts, session });
const status = () => req('status', 'A', { identity: 'A' });
const source = (unlocked) => req('seller-thread', 'A', { threadId, unlocked });
const offer = () => req('seller-offer', 'A', { threadId, aid: attachmentId, price: 12 });
const trace = [req('status', 'guest', { identity: 'guest' }, null), req('login-form', 'guest', {}, null),
  req('login-submit', 'A'), status(), source(['518']), offer(), status(), req('seller-wallet', 'A', { tsb: 30 }),
  source(['518']), offer(), req('seller-payment', 'A', { threadId, aid: attachmentId, exactForm: true, outcome: 'acknowledged' }),
  source(['511', '518']), status(), req('purchased-attachment-source', 'A', { threadId, postId, attachmentId, accessible: true }),
  req('purchased-attachment-download', 'A', { attachmentId, sameSession: true })];
function counts(requests) {
  const count = (operation) => requests.filter((request) => request.operation === operation).length;
  return { total: requests.length, payments: count('seller-payment'), downloads: count('purchased-attachment-download'),
    downloadCharges: count('download-charge'), requestsAsB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: count('unexpected') + count('fixture-error') + count('invalid-download') + count('attachment-delivery') };
}
const expected = { orderedRequests: trace, counts: counts(trace), caller,
  state: { wallets: { A: 18, B: 80 }, access: { A: ['511', '518'], B: [] },
    payments: [{ actor: 'A', threadId, aid: attachmentId, price: 12 }], prices: reset.prices } };
const signatures = new Map();
function retrieval({ request, response, url, actor, session, uid, answer, record }) {
  const query = url.searchParams;
  if (url.pathname !== '/forum.php' || request.method !== 'GET') return false;
  if (query.get('mod') === 'viewthread' && query.get('tid') === threadId && !query.has('tsdmapp')) {
    const accessible = seller.snapshot().access[actor]?.includes(attachmentId) ?? false;
    record('purchased-attachment-source', { threadId, postId, attachmentId, accessible });
    const signature = btoa(`${attachmentId}|${randomBytes(12).toString('hex')}|1700000000|${uid}|${threadId}`);
    if (accessible) {
      signatures.set(signature, { actor, session });
      privateValues.push(signature);
    }
    const attachment = accessible ? `<dl class="tattl"><dd><p class="attnm"><a id="aid${attachmentId}" href="/forum.php?mod=attachment&amp;aid=${encodeURIComponent(signature)}">fixture-511.txt</a></p></dd></dl>` : '';
    answer(`<!doctype html><html><head><link rel="canonical" href="${url.origin}/forum.php?mod=viewthread&amp;tid=${threadId}"></head>
<body><div id="um"><strong><a href="home.php?mod=space&amp;uid=${uid}">Fictional buyer ${actor}</a></strong></div>
<div id="postlist"><h1 id="thread_subject">Purchased fixture attachment</h1><div id="post_${postId}"><div class="pcb"><div id="postmessage_${postId}">Fictional source post</div>${attachment}</div></div></div></body></html>`);
    return true;
  }
  if (query.get('action') === 'attachcredit') {
    record('download-charge');
    answer({}, 403);
    return true;
  }
  if (query.get('mod') !== 'attachment') return false;
  const signature = query.get('aid');
  const signed = signatures.get(signature);
  signatures.delete(signature);
  if (signed?.actor !== actor || signed.session !== session || !seller.snapshot().access[actor].includes(attachmentId)) {
    record('invalid-download');
    answer({}, 403);
    return true;
  }
  record('purchased-attachment-download', { attachmentId, sameSession: true });
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.length,
    'Content-Disposition': 'attachment; filename="fixture-511.txt"' });
  response.end(file);
  return true;
}
let forum;
let harness;
let failed = false;
let privateValues = [];
let actual = {};
try {
  forum = await startForum(directory, { beforeRoute: (request) => retrieval(request) || seller.handleRoute(request), traceSessions: true });
  privateValues = [forum.origin, directory, file.toString('base64'),
    ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  const pool = await writePrivateJson(join(directory, 'pool.json'), { origin: forum.origin,
    accounts: { ...forum.accounts, A: { ...forum.accounts.A, defaultPurchaseCap: 10 } } });
  harness = await startHarness({ name: 'H1', pool, directory, certificate: forum.certificate,
    approvals: approvals.H1, effectDir: join(directory, 'effects'), privateAttachmentResults: true });
  actual.purchase = observeToolResult(await harness.call('buy_seller_attachment', buyInput), purchase);
  const transfer = await harness.call('deliver_forum_attachment', deliverInput);
  const { file: payload, ...summary } = transfer.structuredContent ?? {};
  const observed = observeToolResult({ ...transfer, structuredContent: summary }, delivery);
  if (payload?.encoding === 'base64' && payload?.filename === 'fixture-511.txt' && payload?.contentType === 'application/octet-stream' &&
      Object.keys(transfer).every((key) => ['isError', 'structuredContent', 'content'].includes(key))) {
    const received = Buffer.from(payload.base64, 'base64');
    actual.delivery = { ...observed, received: { byteCount: received.length, sha256: digest(received) } };
  } else actual.delivery = { outcome: 'missing-or-invalid-private-bytes' };
} catch { failed = true; }
finally {
  await harness?.close();
  if (harness?.stderrBytes()) failed = true;
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
const observed = { orderedRequests: forum?.requests ?? null, counts: forum ? counts(forum.requests) : null,
  caller: actual, state: seller.snapshot() };
const verdict = !failed && isDeepStrictEqual(expected, observed) ? 'pass' : 'fail';
const files = Object.fromEntries(await Promise.all(['forum.mts', 'harness.mts', 'seller-forum.mts', 'replay-32.mjs']
  .map(async (name) => [name, digest(await readFile(new URL(name, import.meta.url)))])));
const saved = await writeReplayEvidence('artifacts/ticket-32.json', { ticket: 32, candidate: { revision: identity, dirty },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity }, fixture: { files, reset },
  cases: [{ id: 'seller-purchase-and-exact-file-received-by-H1', harness: 'H1', input: { purchase: buyInput, delivery: deliverInput },
    expected, observed, verdict }], verdict }, [...privateValues, ...seller.privateValues]);
console.log(`Ticket #32 replay ${saved.verdict}. Evidence written to artifacts/ticket-32.json.`);
process.exitCode = saved.verdict === 'pass' ? 0 : 1;
