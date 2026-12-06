import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createContactsFixture } from './contacts-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
if (!launcher) throw new Error('Use an installed packed launcher.');
const install = dirname(dirname(await realpath(launcher)));
const readVersion = async (...path: string[]) => z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(join(install, ...path, 'package.json'), 'utf8'))).version;
const [mcp, sdk] = await Promise.all([readVersion(), readVersion('node_modules', 'tsdm-sdk')]);
const archive = process.env.TSDM_QUALIFICATION_ARCHIVE;
const archiveSha256 = archive && createHash('sha256').update(await readFile(archive)).digest('hex');
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-contacts-'));
const fixture = createContactsFixture();
const cases: unknown[] = [];
const evidence: Record<string, unknown> = { ticket: 50, installed: { mcp, sdk, archiveSha256 }, cases };
const forum = await startForum(directory, { ...fixture.options });
const harnesses: Harness[] = [];
async function call(harness: Harness, tool: string, input: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>> {
  const result = await harness.call(tool, input, options);
  assert.ok(result.structuredContent, `Missing structured result for ${tool}`);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
  const data = Object.fromEntries(Object.entries(result.structuredContent));
  const successful = ['ok', 'atplus', 'ready', 'request-sent', 'approved', 'pending'];
  assert.equal(result.isError ?? false, !successful.includes(String(data.status)));
  return data;
}
try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  const launch = async (name: string) => {
    const harness = await startHarness({ name, directory, pool, approvals: ['A', 'B'],
      certificate: forum.certificate, effectDir: join(directory, 'effects') });
    harnesses.push(harness);
    return harness;
  };
  const h1 = await launch('contacts-one');
  const names = new Set((await h1.listTools()).tools.map(({ name }) => name));
  for (const name of ['list_forum_friends', 'list_mention_suggestions', 'search_mention_members']) {
    assert.ok(names.has(name), `Installed launcher lacks ${name}`);
  }
  const first = await call(h1, 'list_forum_friends', { account: 'A' });
  const second = await call(h1, 'list_forum_friends', { account: 'A', page: first.nextPage });
  const group = await call(h1, 'list_forum_friends', { account: 'A', groupId: '1' });
  const suggestions = await call(h1, 'list_mention_suggestions', { account: 'A' });
  const byName = await call(h1, 'search_mention_members', { account: 'A', query: 'Fictional Birch' });
  const byId = await call(h1, 'search_mention_members', { account: 'A', query: '204' });
  const partial = await call(h1, 'search_mention_members', { account: 'A', query: 'Fictional Bir' });
  const missingAccount = await call(h1, 'list_forum_friends', { account: 'C' });
  const birch = { id: '204', name: 'Fictional Birch' };
  const elm = { id: '205', name: 'Fictional Elm' };
  const groups = [{ id: '0', name: 'Other' }, { id: '1', name: 'Study' }];
  assert.deepEqual(first, { status: 'ok', account: 'A', uid: '101', page: 1, nextPage: 2, members: [{ ...birch, groupId: '1' }], groups });
  assert.deepEqual(second, { status: 'ok', account: 'A', uid: '101', page: 2, nextPage: null, members: [{ ...elm, groupId: '0' }], groups });
  assert.deepEqual(group, { ...first, nextPage: null });
  assert.deepEqual(suggestions, { status: 'atplus', account: 'A', uid: '101', recent: [elm], friends: [birch] });
  for (const result of [byName, byId]) assert.deepEqual(result, { status: 'ok', account: 'A', uid: '101', members: [birch] });
  assert.deepEqual(partial, { status: 'ok', account: 'A', uid: '101', members: [] });
  assert.equal(missingAccount.status, 'account_not_approved');
  assert.deepEqual(forum.requests.filter((row) => row.operation === 'mention-search').map(({ method }) => method), ['POST', 'POST', 'POST']);
  assert.equal(fixture.effects.length, 0);
  cases.push({ id: 'contact-pages-groups-and-exact-mentions', first, second, group, suggestions, byName, byId, partial, missingAccount });
  for (const name of ['list_incoming_friend_requests', 'review_friend_request', 'send_friend_request', 'approve_friend_request']) {
    assert.ok(names.has(name), `Installed launcher lacks ${name}`);
  }
  const h2 = await launch('contacts-two');
  const send = { account: 'A', memberId: '206', groupId: '1', note: 'Fictional hello' };
  const approve = { account: 'A', memberId: '207', noticeId: '601', groupId: '0' };
  const review = (input: Record<string, unknown>, mode = 'send', harness = h1) =>
    call(harness, 'review_friend_request', { ...input, mode });
  const commit = (tool: string, input: Record<string, unknown>, confirmation: unknown, harness = h1, options?: RequestOptions) =>
    call(harness, tool, { ...input, confirmation, confirm: true }, options);
  function expectStatus(value: Record<string, unknown>, status: string) {
    assert.equal(value.status, status);
    const { confirmation: _, handoff, ...safe } = value;
    cases.push({ ...safe, effectCount: fixture.effects.length, ...(Boolean(handoff) && { handoff: true }) });
  }
  const unchanged = () => assert.equal(fixture.effects.length, 0);
  const inbox = await call(h1, 'list_incoming_friend_requests', { account: 'A' });
  assert.deepEqual(inbox.requests, [{ noticeId: '601', memberId: '207' }]);
  const foreign = { ...approve, account: 'B' };
  const requested = await review(send);
  expectStatus(requested, 'ready');
  assert.deepEqual(requested.terms, { cost: { amount: 2, currency: 'tsb' }, groupId: '1',
    groups: [{ id: '0', label: 'Other' }, { id: '1', label: 'Study' }] });
  assert.equal(requested.note, send.note);
  assert.deepEqual(requested.member, { id: '206', name: 'Fictional Cedar' });
  unchanged();
  expectStatus(await call(h1, 'send_friend_request', { ...send, confirmation: requested.confirmation }), 'confirmation_required');
  expectStatus(await call(h1, 'send_friend_request', { ...send, confirm: true }), 'confirmation_required');
  expectStatus(await commit('send_friend_request', { ...send, note: 'Changed' }, requested.confirmation), 'stale_review');
  expectStatus(await commit('send_friend_request', { ...send, groupId: '0' }, requested.confirmation), 'stale_review');
  expectStatus(await commit('send_friend_request', { ...send, memberId: '228' }, requested.confirmation), 'stale_review');
  expectStatus(await commit('send_friend_request', { ...send, account: 'B' }, requested.confirmation), 'stale_review');
  expectStatus(await review(foreign, 'approve'), 'request_not_visible');
  expectStatus(await review({ ...approve, noticeId: '602' }, 'approve'), 'request_not_visible');
  expectStatus(await review({ ...approve, memberId: '228' }, 'approve'), 'request_not_visible');
  fixture.setApprovalRoute('/home.php?mod=spacecp&ac=friend&op=add&uid=228&from=notice');
  expectStatus(await review(approve, 'approve'), 'request_not_visible');
  fixture.setApprovalRoute();
  const incoming = await review(approve, 'approve');
  expectStatus(incoming, 'ready');
  expectStatus(await commit('approve_friend_request', foreign, incoming.confirmation), 'stale_review');
  fixture.hideRequest(true);
  expectStatus(await commit('approve_friend_request', approve, incoming.confirmation), 'request_not_visible');
  fixture.hideRequest(false);
  fixture.setApprovalRoute('/home.php?from=notice&uid=207&mod=spacecp&ac=friend&op=add');
  expectStatus(await commit('approve_friend_request', approve, incoming.confirmation), 'changed_terms');
  fixture.setApprovalRoute();
  fixture.setCost(3);
  expectStatus(await commit('send_friend_request', send, requested.confirmation), 'changed_terms');
  fixture.setCost(2);
  fixture.setStudyLabel('Changed group');
  expectStatus(await commit('send_friend_request', send, requested.confirmation), 'changed_terms');
  fixture.setStudyLabel('Study');
  expectStatus(await commit('send_friend_request', send, requested.confirmation, h2), 'stale_review');
  unchanged();
  assert.ok(forum.expireSession('session-1'));
  expectStatus(await commit('send_friend_request', send, requested.confirmation), 'stale_review');
  unchanged();

  const firstReview = await review(send);
  const competingReview = await review(send, 'send', h2);
  const held = fixture.holdEffect();
  const dispatch = commit('send_friend_request', send, firstReview.confirmation);
  assert.equal(await Promise.race([held.entered.then(() => 'held'), dispatch.then(() => 'completed')]), 'held');
  const waiting = Promise.withResolvers<string>();
  const sameHarness = commit('send_friend_request', send, firstReview.confirmation);
  const competing = commit('send_friend_request', send, competingReview.confirmation, h2, { timeout: 5000,
    onprogress: ({ message }) => { if (message === 'Waiting for account friendship coordination') waiting.resolve('waiting'); } });
  const firstSignal = await Promise.race([waiting.promise, competing.then(() => 'completed', () => 'failed')]);
  held.release();
  assert.equal(firstSignal, 'waiting');
  cases.push({ id: 'competing-harness-blocked-while-effect-active', firstSignal });
  expectStatus(await dispatch, 'request-sent');
  expectStatus(await competing, 'stale_review');
  expectStatus(await sameHarness, 'stale_review');
  expectStatus(await commit('send_friend_request', send, firstReview.confirmation), 'stale_review');
  assert.equal(fixture.effects.length, 1);
  expectStatus(await review(send), 'pending');

  const reopened = await review(approve, 'approve');
  expectStatus(await commit('approve_friend_request', approve, reopened.confirmation), 'approved');
  assert.equal(fixture.effects.length, 2);
  const afterApprovalA = await call(h1, 'list_incoming_friend_requests', { account: 'A' });
  const afterApprovalB = await call(h2, 'list_incoming_friend_requests', { account: 'B' });
  assert.deepEqual(afterApprovalA.requests, []);
  assert.deepEqual(afterApprovalB.requests, [{ noticeId: '602', memberId: '207' }]);
  cases.push({ id: 'approval-removed-only-acting-accounts-request', afterApprovalA, afterApprovalB });

  const dropped = { account: 'A', memberId: '208', noticeId: '603' };
  fixture.addDroppedApproval();
  const beforeDrop = await review(dropped, 'approve');
  expectStatus(await commit('approve_friend_request', dropped, beforeDrop.confirmation), 'unknown');
  expectStatus(await commit('approve_friend_request', dropped, beforeDrop.confirmation), 'stale_review');
  const independent = await call(h2, 'list_forum_friends', { account: 'A', groupId: '1' });
  assert.ok(Array.isArray(independent.members));
  assert.ok(independent.members.some(({ id }) => id === '208'));
  cases.push({ id: 'independent-friend-read-after-lost-receipt', result: independent });
  const refused = { account: 'A', memberId: '220' };
  const beforeRefusal = await review(refused);
  expectStatus(await commit('send_friend_request', refused, beforeRefusal.confirmation), 'refused');
  expectStatus(await review({ account: 'A', memberId: '221' }), 'browser_handoff');
  expectStatus(await review({ account: 'A', memberId: '222' }), 'browser_handoff');
  const beforeWrongIdentity = await review(refused);
  forum.setIdentityFault('B');
  expectStatus(await commit('send_friend_request', refused, beforeWrongIdentity.confirmation), 'wrong_account');
  assert.deepEqual(fixture.effects, [
    { actor: 'A', mode: 'send', memberId: '206', groupId: '1', note: send.note, method: 'POST' },
    { actor: 'A', mode: 'approve', memberId: '207', groupId: '0', note: null, method: 'POST' },
    { actor: 'A', mode: 'approve', memberId: '208', groupId: '1', note: null, method: 'POST' },
    { actor: 'A', mode: 'send', memberId: '220', groupId: '1', note: '', method: 'POST' },
  ]);
  assert.deepEqual(fixture.snapshot(), { sent: ['101:206'], approved: ['101:207', '101:208'], creditsDebited: 2 });
  assert.equal(forum.requests.filter((row) => row.operation === 'unexpected' || row.operation === 'fixture-error' || row.operation === 'unsafe-friend-get').length, 0);
  assert.ok(harnesses.every((harness) => harness.stderrBytes() === 0));
  evidence.verdict = 'pass';
} finally {
  evidence.requests = forum.requests;
  evidence.counts = { total: forum.requests.length, effectfulGet: forum.requests.filter(({ operation }) => operation === 'unsafe-friend-get').length,
    friendshipEffects: fixture.effects.length };
  evidence.effects = fixture.effects;
  evidence.state = fixture.snapshot();
  await Promise.all(harnesses.map((harness) => harness.close()));
  await forum.close();
  await rm(directory, { recursive: true, force: true });
  await mkdir('artifacts', { recursive: true });
  await writeFile('artifacts/ticket-50.json', JSON.stringify(evidence, null, 2) + '\n');
}
