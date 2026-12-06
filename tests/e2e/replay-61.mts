import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { packetPublishForum } from './packet-publish-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const archive = process.argv[2] ?? process.env.TSDM_QUALIFICATION_ARCHIVE;
if (!launcher || !archive) throw new Error('Provide the installed launcher and its archive.');
const install = dirname(dirname(await realpath(launcher)));
const version = async (...path: string[]) => JSON.parse(await readFile(join(install, ...path, 'package.json'), 'utf8')).version;
const sha256 = async (file: string | URL) => createHash('sha256').update(await readFile(file)).digest('hex');
const [mcp, sdk, archiveSha256, launcherSha256] = await Promise.all([version(), version('node_modules', 'tsdm-sdk'), sha256(archive), sha256(launcher)]);
const fixtureFiles = Object.fromEntries(await Promise.all(['replay-61.mts', 'packet-publish-forum.mts', 'forum.mts', 'harness.mts']
  .map(async (file) => [file, await sha256(new URL(file, import.meta.url))])));
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-packet-publish-'));
const fixture = packetPublishForum();
const forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true });
fixture.useWallet(forum.setSpendableTsb);
const harnesses: Harness[] = [];
const cases: unknown[] = [];
const secrets = [...fixture.secrets, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
let checkpoint = 'initialize';
let failure: string | undefined;
let unexpectedStderr = false;
let verdict = 'fail';
const success = new Set(['ok', 'ready', 'browser-handoff', 'created', 'moderation']);
const asRecord = (value: unknown) => Object.fromEntries(Object.entries(value ?? {}));

async function call(id: string, harness: Harness, tool: string, args: Record<string, unknown>, expected: string, options?: RequestOptions) {
  checkpoint = id;
  const received = await harness.call(tool, args, options);
  assert.ok(received.structuredContent);
  const data = asRecord(received.structuredContent);
  assert.deepEqual(received.content, [{ type: 'text', text: JSON.stringify(data) }]);
  assert.ok(secrets.every((secret) => !JSON.stringify(data).includes(secret)));
  if (data.status !== expected) cases.push({ id, expected, actualStatus: typeof data.status === 'string' && /^[a-z_-]+$/.test(data.status) ? data.status : 'unrecognized' });
  assert.equal(data.status, expected);
  assert.equal(received.isError ?? false, !success.has(expected));
  const { confirmation, expiresAt: _, destination, post, ...safe } = data;
  if (typeof confirmation === 'string') secrets.push(confirmation);
  const { threadId, postId } = asRecord(post);
  cases.push({ id, tool, result: { ...safe, ...(destination && { handoff: true }), ...(post && { post: { threadId, postId } }) } });
  return data;
}

try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const name of ['packet-publisher-one', 'packet-publisher-two']) {
    harnesses.push(await startHarness({ name, directory, pool, approvals: ['A', 'B'], certificate: forum.certificate, effectDir: join(directory, 'effects') }));
  }
  const [h1, h2] = harnesses;
  checkpoint = 'installed-packet-publication-tools';
  const names = new Set((await h1.listTools()).tools.map(({ name }) => name));
  for (const name of ['review_red_packet_thread', 'publish_red_packet_thread', 'read_published_red_packet_thread']) assert.ok(names.has(name));
  const { draft } = fixture;
  const review = (id: string, input = draft, expected = 'ready', harness = h1) => call(id, harness, 'review_red_packet_thread', input, expected);
  const publish = (id: string, confirmation: unknown, expected: string, input = draft, harness = h1, options?: RequestOptions) =>
    call(id, harness, 'publish_red_packet_thread', { ...input, confirmation, confirm: true }, expected, options);
  const read = (id: string, account: string, expected = 'ok', boardId = '7', threadId = '42') =>
    call(id, h1, 'read_published_red_packet_thread', { account, boardId, threadId }, expected);
  const original = await review('review-exact-native-terms');
  const quote = asRecord(original.terms);
  assert.deepEqual(quote.credit, { id: '2', title: '天使币', unit: 'tsb' });
  assert.deepEqual([quote.total, quote.shares, quote.split, quote.requireReply, quote.fee, quote.quotedDebit], [20, 4, 'even', true, 2, 22]);
  assert.deepEqual([quote.hasPassword, quote.hasRecipients, quote.expiresAfterHours, quote.minimumPerShare, quote.maxShares], [true, true, '6', 2, 10]);
  assert.deepEqual(quote.offeredSplits, ['lucky', 'even']);
  assert.deepEqual(quote.offeredExpiryHours, ['6', '24']);
  await review('invalid-even-share-division', { ...draft, settings: { ...draft.settings, total: 17 } }, 'invalid-input');
  await review('unknown-expiry-option', { ...draft, settings: { ...draft.settings, expiresAfterHours: '9' } }, 'invalid-input');
  await review('insufficient-spendable-balance', { ...draft, settings: { ...draft.settings, total: 92 } }, 'insufficient_credits');
  await publish('confirmation-required', undefined, 'confirmation_required');
  await call('confirm-flag-required', h1, 'publish_red_packet_thread', { ...draft, confirmation: original.confirmation }, 'confirmation_required');
  await publish('changed-draft', original.confirmation, 'stale_review', { ...draft, subject: 'Changed packet draft' });
  await publish('changed-conditions', original.confirmation, 'stale_review', { ...draft, settings: { ...draft.settings, requireReply: false } });
  await publish('wrong-account', original.confirmation, 'stale_review', { ...draft, account: 'B' });
  await publish('wrong-board', original.confirmation, 'stale_review', { ...draft, boardId: '8' });
  await publish('wrong-harness', original.confirmation, 'stale_review', draft, h2);
  fixture.setFee(3);
  await publish('changed-fee', original.confirmation, 'changed_terms');
  fixture.setFee(2);
  const controls = await review('review-before-controls-change');
  fixture.setMaximum(8);
  await publish('changed-share-limit', controls.confirmation, 'changed_terms');
  fixture.setMaximum(10);
  fixture.setCurrencyVisible(false);
  await review('unknown-denomination-handoff', draft, 'browser-handoff');
  fixture.setCurrencyVisible(true);
  fixture.setEditorFee(4);
  const extraFee = await review('separate-editor-fee-requires-native-review', draft, 'browser-handoff');
  assert.deepEqual(extraFee.charge, { amount: 4, currency: 'tsb' });
  fixture.setEditorFee();
  fixture.setAmbiguousFee(true);
  await review('ambiguous-native-fees-require-native-review', draft, 'browser-handoff');
  fixture.setAmbiguousFee(false);
  const expired = await review('review-before-session-expiration');
  assert.ok(forum.expireSession('session-1'));
  await publish('changed-session-stops', expired.confirmation, 'stale_review');
  assert.equal(fixture.effects.length, 0);

  const first = await review('first-publication-review');
  const other = await review('competing-publication-review', draft, 'ready', h2);
  const hold = fixture.holdEffect();
  const firstCall = publish('confirmed-publication', first.confirmation, 'created');
  let otherCall: Promise<unknown> | undefined;
  try {
    assert.equal(await Promise.race([hold.entered.then(() => 'held'), firstCall.then(() => 'completed')]), 'held');
    const waiting = Promise.withResolvers<string>();
    otherCall = publish('competing-confirmation', other.confirmation, 'stale_review', draft, h2, { timeout: 5000,
      onprogress: ({ message }) => { if (message === 'Waiting for account credit coordination') waiting.resolve('waiting'); } });
    assert.equal(await Promise.race([waiting.promise, otherCall.then(() => 'completed', () => 'failed')]), 'waiting');
  } finally { hold.release(); await otherCall; }
  const created = await firstCall;
  assert.deepEqual(asRecord(created.packet), { packetId: '77', shares: 4, split: 'even', requireReply: true, hasPassword: true, hasRecipients: true, total: 20, expiresAfterHours: '6' });
  assert.deepEqual(asRecord(created.balance), { status: 'observed', before: 90, after: 68, observedDebit: 22 });
  assert.equal(!!fixture.snapshot()?.secretsMatched, true);
  assert.equal(fixture.snapshot()?.expiresAfterHours, '6');
  assert.equal(fixture.effects.length, 1);
  await publish('used-confirmation', first.confirmation, 'stale_review');
  const packet = await read('independent-packet-read', 'A');
  assert.deepEqual(packet.packet, created.packet);
  await read('wrong-board-independent-read', 'A', 'unavailable', '8');
  await read('wrong-viewer-independent-read', 'B', 'unavailable');

  fixture.setMode('refused');
  await publish('forum-refusal', (await review('review-refusal')).confirmation, 'refused');
  assert.deepEqual(fixture.wallet(), { A: 68, B: 90 });
  fixture.setMode('moderation');
  await publish('forum-moderation', (await review('review-moderation')).confirmation, 'moderation');
  fixture.setMode('drop');
  fixture.setActualExtra(1);
  const otherAccount = { ...draft, account: 'B' };
  const pending = await review('review-before-lost-receipt', otherAccount);
  const lost = await publish('lost-receipt', pending.confirmation, 'unknown', otherAccount);
  assert.equal(lost.packet, undefined);
  assert.deepEqual(lost.balance, { status: 'observed', before: 90, after: 67, observedDebit: 23 });
  assert.equal(asRecord((await read('independent-packet-after-lost-receipt', 'B', 'ok', '7', '43')).packet).packetId, '78');
  await publish('lost-receipt-blocks-repeat', pending.confirmation, 'unknown', otherAccount);
  await review('pending-effect-blocks-new-spending', otherAccount, 'unknown', h2);
  assert.equal(fixture.effects.length, 4);
  assert.ok(fixture.effects.every(({ method }) => method === 'POST'));
  verdict = 'pass';
} catch { failure = checkpoint; } finally {
  for (const harness of harnesses) { await harness.close(); unexpectedStderr ||= harness.stderrBytes() !== 0; }
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const requests = forum.requests.map(({ session: _, ...safe }) => safe);
const counts = { requests: requests.length, publicationEffects: fixture.effects.length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length };
if (unexpectedStderr || counts.unexpected) verdict = 'fail';
await mkdir('artifacts', { recursive: true });
const report = JSON.stringify({ ticket: 61, installed: { mcp, sdk, archive: basename(archive), archiveSha256, launcherSha256 }, fixtureFiles,
  verdict, failure, unexpectedStderr, counts, cases, requests, stored: fixture.snapshot(), wallet: fixture.wallet(), effects: fixture.effects }, null, 2);
if (secrets.some((value) => report.includes(value))) throw new Error('Private value in replay report.');
await writeFile('artifacts/ticket-61.json', report + '\n', { mode: 0o600 });
console.log(`Ticket #61 replay ${verdict}. Evidence written to artifacts/ticket-61.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
