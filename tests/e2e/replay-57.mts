import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createPollFixture, pollDraft } from './polls-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its archive.');
const install = dirname(dirname(await realpath(launcher)));
const version = async (...path: string[]) => z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(join(install, ...path, 'package.json'), 'utf8'))).version;
const [mcp, sdk, archiveBytes] = await Promise.all([version(), version('node_modules', 'tsdm-sdk'), readFile(archive)]);
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-poll-'));
const fixture = createPollFixture();
const forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true, statusFields: { thread_lists: ['poll_voters'] } });
const cases: unknown[] = [];
const evidence: Record<string, unknown> = { ticket: 57, installed: { mcp, sdk, archiveSha256: createHash('sha256').update(archiveBytes).digest('hex') },
  cases, verdict: 'fail' };
const harnesses: Harness[] = [];
const successes = ['ready', 'created', 'moderation', 'poll-voted', 'ok', 'browser-handoff', 'already-voted'];
async function call(harness: Harness, tool: string, input: Record<string, unknown>, expected: string, options?: RequestOptions) {
  const result = await harness.call(tool, input, options);
  assert.ok(result.structuredContent, `Missing structured result for ${tool}`);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
  const data = Object.fromEntries(Object.entries(result.structuredContent));
  assert.equal(data.status, expected, tool);
  assert.equal(result.isError ?? false, !successes.includes(expected), tool);
  const { confirmation: _, expiresAt: __, destination, postURL, ...safe } = data;
  cases.push({ tool, ...safe, ...(Boolean(destination) && { handoff: true }), ...(Boolean(postURL) && { receiptURL: true }), effects: fixture.effects.length });
  return data;
}
try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  const launch = async (name: string) => {
    const h = await startHarness({ name, directory, pool, approvals: ['A', 'B'], certificate: forum.certificate, effectDir: join(directory, 'effects') });
    harnesses.push(h);
    return h;
  };
  const h1 = await launch('poll-one');
  const h2 = await launch('poll-two');
  const names = new Set((await h1.listTools()).tools.map(({ name }) => name));
  for (const name of ['review_poll_thread', 'publish_poll_thread']) assert.ok(names.has(name), `Installed launcher lacks ${name}`);
  const review = (input = pollDraft, harness = h1, status = 'ready') => call(harness, 'review_poll_thread', input, status);
  const publish = (confirmation: unknown, status: string, input = pollDraft, harness = h1, options?: RequestOptions) =>
    call(harness, 'publish_poll_thread', { ...input, confirm: true, confirmation }, status, options);
  const reviewed = await review();
  assert.ok(typeof reviewed.confirmation === 'string');
  assert.deepEqual(reviewed.selection, { choices: ['Amber', 'Violet'], maxChoices: 2, expiresAfterDays: 3, resultsAfterVote: true, publicVotes: true });
  assert.deepEqual(reviewed.terms, { minOptions: 2, maxOptions: 20, defaultMaxChoices: 1, defaultExpiresAfterDays: null,
    defaultResultsAfterVote: false, defaultPublicVotes: false, offered: { maxChoices: true, expiresAfterDays: true, resultsAfterVote: true, publicVotes: true }, cost: null });
  assert.equal(fixture.effects.length, 0);
  await call(h1, 'publish_poll_thread', { ...pollDraft, confirmation: reviewed.confirmation }, 'confirmation_required');
  await publish(undefined, 'confirmation_required');
  await publish(reviewed.confirmation, 'stale_review', { ...pollDraft, choices: ['Amber', 'Ochre'] });
  await publish(reviewed.confirmation, 'stale_review', { ...pollDraft, publicVotes: false });
  await publish(reviewed.confirmation, 'stale_review', { ...pollDraft, subject: 'Changed poll' });
  await publish(reviewed.confirmation, 'stale_review', { ...pollDraft, boardId: '8' });
  await publish(reviewed.confirmation, 'stale_review', { ...pollDraft, account: 'B' });
  await publish(reviewed.confirmation, 'stale_review', pollDraft, h2);
  fixture.setLimit(12);
  await publish(reviewed.confirmation, 'changed_terms');
  fixture.setLimit(20);
  await publish(reviewed.confirmation, 'stale_review');
  const beforeEditorCost = await review();
  fixture.setEditorCost(4);
  assert.deepEqual((await publish(beforeEditorCost.confirmation, 'browser-handoff')).cost, { amount: 4, currency: 'tsb' });
  fixture.setEditorCost();
  await publish(beforeEditorCost.confirmation, 'stale_review');
  const beforeSessionChange = await review();
  assert.ok(forum.expireSession('session-1'));
  await publish(beforeSessionChange.confirmation, 'stale_review');
  assert.equal(fixture.effects.length, 0);
  const first = await review();
  const other = await review(pollDraft, h2);
  const held = fixture.holdEffect();
  const submission = publish(first.confirmation, 'created');
  assert.equal(await Promise.race([held.entered.then(() => 'held'), submission.then(() => 'completed')]), 'held');
  const waiting = Promise.withResolvers<string>();
  const duplicate = publish(first.confirmation, 'stale_review');
  const competitor = publish(other.confirmation, 'stale_review', pollDraft, h2, { timeout: 5000,
    onprogress: ({ message }) => { if (message === 'Waiting for account special-thread coordination') waiting.resolve('waiting'); } });
  const contention = await Promise.race([waiting.promise, competitor.then(() => 'completed', () => 'failed')]);
  held.release();
  assert.equal(contention, 'waiting');
  cases.push({ id: 'competing-harness-waited-for-effect', contention });
  const created = await submission;
  await Promise.all([duplicate, competitor]);
  assert.equal(created.threadId, '42');
  assert.equal(created.postId, '901');
  assert.deepEqual(fixture.snapshot(), { uid: '101', subject: pollDraft.subject, message: pollDraft.message,
    choices: pollDraft.choices, maxChoices: 2, expiresAfterDays: 3, resultsAfterVote: true, publicVotes: true });
  assert.deepEqual(fixture.effects, [{ operation: 'publish', actor: 'A', method: 'POST' }]);
  for (const name of ['review_poll_vote', 'vote_in_poll', 'read_poll_voters']) assert.ok(names.has(name), `Installed launcher lacks ${name}`);
  fixture.setMode('refused');
  await publish((await review()).confirmation, 'refused');
  fixture.setMode('moderation');
  await publish((await review()).confirmation, 'moderation');
  fixture.setMode('browser');
  assert.ok(String((await review(pollDraft, h1, 'browser-handoff')).destination).endsWith('fid=7&special=1'));
  fixture.setMode('created');
  assert.equal(fixture.effects.length, 3);

  const vote = { account: 'A', boardId: '7', threadId: '42', choiceIds: ['201', '202'] };
  const voteReview = (input = vote, status = 'ready', harness = h1) => call(harness, 'review_poll_vote', input, status);
  const submitVote = (confirmation: unknown, status: string, input = vote, harness = h1) =>
    call(harness, 'vote_in_poll', { ...input, confirmation, confirm: true }, status);
  const reviewedVote = await voteReview();
  assert.deepEqual(reviewedVote.terms, { method: 'POST', choices: [{ id: '201', label: 'Amber' }, { id: '202', label: 'Violet' }], maxChoices: 2, cost: null });
  assert.deepEqual(reviewedVote.selection, { choiceIds: ['201', '202'] });
  await voteReview({ ...vote, choiceIds: ['999'] }, 'invalid-input');
  await voteReview({ ...vote, choiceIds: ['201', '201'] }, 'invalid-input');
  await voteReview({ ...vote, boardId: '8' }, 'invalid-response');
  await submitVote(reviewedVote.confirmation, 'stale_review', { ...vote, choiceIds: ['202'] });
  await submitVote(reviewedVote.confirmation, 'stale_review', { ...vote, threadId: '43' });
  fixture.setVoteLabel('Changed Violet');
  await submitVote(reviewedVote.confirmation, 'changed_terms');
  fixture.setVoteLabel();
  await submitVote(reviewedVote.confirmation, 'stale_review');
  const beforeVoteCost = await voteReview();
  fixture.setVoteCost(3);
  assert.deepEqual((await submitVote(beforeVoteCost.confirmation, 'browser-handoff')).cost, { amount: 3, currency: 'tsb' });
  fixture.setVoteCost();
  await submitVote(beforeVoteCost.confirmation, 'stale_review');
  assert.equal(fixture.effects.length, 3);
  const authorizedVote = await voteReview();
  await submitVote(authorizedVote.confirmation, 'poll-voted');
  await submitVote(authorizedVote.confirmation, 'stale_review');
  assert.deepEqual(fixture.voteState(), { '101': ['201', '202'] });
  const voters = { account: 'A', threadId: '42', optionId: '201', page: 1 };
  const visible = await call(h2, 'read_poll_voters', voters, 'ok');
  assert.deepEqual(visible.rows, [{ memberId: '101', name: 'Fictional Voter A' }]);
  fixture.setVoterVisibility(false);
  const hidden = await call(h2, 'read_poll_voters', { ...voters, account: 'B' }, 'withheld');
  assert.equal(hidden.rows, undefined);
  fixture.setVoterVisibility(true);

  const voteB = { ...vote, account: 'B', choiceIds: ['202'] };
  const beforeDrop = await voteReview(voteB, 'ready', h2);
  fixture.setDropVote(true);
  await submitVote(beforeDrop.confirmation, 'unknown', voteB, h2);
  await submitVote(beforeDrop.confirmation, 'stale_review', voteB, h2);
  const independent = await call(h1, 'read_poll_voters', { ...voters, optionId: '202' }, 'ok');
  assert.deepEqual(independent.rows, [{ memberId: '101', name: 'Fictional Voter A' }, { memberId: '202', name: 'Fictional Voter B' }]);
  assert.deepEqual(fixture.voteState(), { '101': ['201', '202'], '202': ['202'] });
  assert.deepEqual(fixture.effects, [
    { operation: 'publish', actor: 'A', method: 'POST' }, { operation: 'publish', actor: 'A', method: 'POST' },
    { operation: 'publish', actor: 'A', method: 'POST' }, { operation: 'vote', actor: 'A', method: 'POST' },
    { operation: 'vote', actor: 'B', method: 'POST' },
  ]);
  const beforeWrongAccount = await review();
  forum.setIdentityFault('B');
  await publish(beforeWrongAccount.confirmation, 'wrong_account');
  assert.equal(fixture.effects.length, 5);
  assert.equal(forum.requests.filter(({ operation }) => ['unexpected', 'fixture-error', 'unexpected-effect-get'].includes(operation)).length, 0);
  assert.ok(harnesses.every((h) => h.stderrBytes() === 0));
  evidence.verdict = 'pass';
} finally {
  evidence.requests = forum.requests.map(({ session: _, ...safe }) => safe);
  evidence.effects = fixture.effects;
  evidence.state = { poll: fixture.snapshot(), votes: fixture.voteState() };
  evidence.counts = { requests: forum.requests.length, effects: fixture.effects.length,
    effectfulGets: forum.requests.filter(({ operation }) => operation === 'unexpected-effect-get').length };
  await Promise.all(harnesses.map((h) => h.close()));
  await forum.close();
  await rm(directory, { recursive: true, force: true });
  await mkdir('artifacts', { recursive: true });
  await writeFile('artifacts/ticket-57.json', JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
}
