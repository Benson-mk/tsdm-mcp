import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import type { Facts, Forum, ForumRequest, Harness, Observation, ReplayCase, ReplayOutcome, TraceEvidence } from './authoring-replay-types.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createReplyFixture, initialThreads, type ReplyOutcome } from './reply-forum.mts';
import { interruptAfterAcceptance } from './send-interruption.mts';

type Evidence = TraceEvidence & { harnessResult: Observation };
type AcceptedReplies = ReturnType<ReturnType<typeof createReplyFixture>['snapshot']>;
type FixtureOutcome = { acceptedReplies?: AcceptedReplies; expectedAcceptedReplies?: AcceptedReplies };
type ReplyReceipt = { status: 'published'; postURL: string } | { status: 'moderation' | 'refused' | 'unknown' }
  | { status: 'not_submitted'; reason: string };
type ReplyExpected = ReplyReceipt & { account?: string; uid?: string; boardId: string; threadId: string };
type SendCase = { account?: string; threadId: string; message: string; plan?: ReplyOutcome;
  expected: ReplyExpected; isError?: boolean; requests: ForumRequest[]; faultPoint?: string };

const reportPath = 'artifacts/ticket-22.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const outcome: ReplayOutcome = {};
const fixtureOutcome: FixtureOutcome = {};
const report = {
  ...outcome,
  ticket: 22,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { ...fixtureOutcome, replaySha256: await hash(import.meta.url), sha256: await hash('./reply-forum.mts'), sharedForumSha256: await hash('./forum.mts'),
    interruptionSha256: await hash('./send-interruption.mts'),
    reset: { threads: initialThreads, accounts: { A: { uid: '101' }, B: { uid: '202' } },
      approvals: { H1: ['A', 'B'] }, acceptedReplies: 0, signedInSessions: 0 } },
  cases: [] as ReplayCase<Evidence>[],
};
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-replies-'));
const fixture = createReplyFixture();
let forum: Forum | undefined;
let pool: string;
let harness: Harness | undefined;

const request = (operation: string, actor: string, facts: Facts = {}): ForumRequest => ({
  operation, method: ['login-submit', 'reply-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts,
});
const status = (actor: string) => request('status', actor, { identity: actor });
const signIn = (actor: string) => [status('guest'), request('login-form', 'guest'), request('login-submit', actor), status(actor)];
const form = (actor: string, threadId: string, allowed = true) => request('reply-form', actor, { boardId: '2', threadId, allowed });
const submit = (actor: string, threadId: string, effect: ReplyOutcome['outcome'], postId?: string) => request('reply-submit', actor, { boardId: '2', threadId,
  messageMatches: true, effect, ...(postId && { postId }) });
const counts = (requests: ForumRequest[]) => ({
  total: requests.length,
  asA: requests.filter(({ actor }) => actor === 'A').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  replySubmissions: requests.filter(({ operation }) => operation === 'reply-submit').length,
  acceptedReplies: requests.filter(({ operation, postId }) => operation === 'reply-submit' && postId).length,
  unexpected: requests.filter(({ operation, effect }) => ['unexpected', 'fixture-error'].includes(operation) || effect === 'invalid-request').length,
});
const toolResult = (data: Facts, isError = false) => ({ outcome: 'tool-result', isError, data });
const accountFields = (account?: string) => account ? { account, uid: account === 'A' ? '101' : '202' } : {};
const replyResult = (receipt: ReplyReceipt, account: string | undefined, threadId: string, verified = true): ReplyExpected => {
  const fields = { status: receipt.status, ...(verified ? accountFields(account) : account && { account }), boardId: '2', threadId };
  return { ...fields, ...receipt };
};

async function launch(name: string) {
  assert(forum);
  harness = await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: report.fixture.reset.approvals.H1 });
}
async function closeHarness() {
  if (!harness) return;
  await harness.close();
  if (harness.stderrBytes()) report.unexpectedStderr = true;
  harness = undefined;
}
const callReply = (input: Facts, expected: Facts, isError = false) => async () => {
  assert(harness);
  return observeToolResult(await harness.call('reply_to_thread', input), expected, isError);
};
async function runCase(id: string, input: Facts, orderedRequests: ForumRequest[], harnessResult: Observation,
  invoke: () => Promise<Observation>, faultPoint: string | null = null) {
  assert(forum);
  const start = forum.requests.length;
  let result: Observation;
  try { result = await invoke(); } catch { result = { outcome: 'harness-call-failed' }; }
  const expected = { orderedRequests, counts: counts(orderedRequests), harnessResult };
  const trace = forum.requests.slice(start);
  const observed = { orderedRequests: trace, counts: counts(trace), harnessResult: result };
  report.cases.push({ id, harness: 'H1', input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return result;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute });
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  await launch('H1');

  const { origin } = forum;
  const exact = (threadId: string, postId: string) => `${origin}/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`;
  const selected = (account: string | undefined, threadId: string) => ({ ...(account && { account }), boardId: '2', threadId });
  async function sendCase(id: string, { account, threadId, message, plan, expected, isError = false, requests, faultPoint }: SendCase) {
    const selection = selected(account, threadId);
    if (plan) fixture.expectReply({ ...plan, message });
    return runCase(id, selection, requests, toolResult(expected, isError),
      callReply({ ...selection, message }, expected, isError), faultPoint);
  }

  await sendCase('published-with-exact-permalink', { account: 'A', threadId: '90', message: 'A clear sky after dusk.',
    plan: { outcome: 'published', postId: '9002' }, expected: replyResult({ status: 'published', postURL: exact('90', '9002') }, 'A', '90'),
    requests: [...signIn('A'), form('A', '90'), submit('A', '90', 'published', '9002')] });
  await sendCase('moderation-acknowledged-without-a-public-permalink', { account: 'A', threadId: '90',
    message: 'An observation for review.', plan: { outcome: 'moderation', postId: '9003' }, expected: replyResult({ status: 'moderation' }, 'A', '90'),
    requests: [status('A'), form('A', '90'), submit('A', '90', 'moderation', '9003')] });
  await sendCase('forum-refuses-one-dispatched-reply', { account: 'A', threadId: '90', message: 'This reply hits the posting limit.',
    plan: { outcome: 'refused' }, expected: replyResult({ status: 'refused' }, 'A', '90'), isError: true,
    requests: [status('A'), form('A', '90'), submit('A', '90', 'refused')] });
  await sendCase('missing-account-stops-before-forum-requests', { threadId: '90', message: 'A deliberate draft without a selection.',
    expected: replyResult({ status: 'not_submitted', reason: 'account_required' }, undefined, '90', false), isError: true, requests: [] });
  await sendCase('empty-draft-stops-before-opening-a-form', { account: 'A', threadId: '90', message: '  ',
    expected: replyResult({ status: 'not_submitted', reason: 'empty_message' }, 'A', '90'), isError: true, requests: [status('A')] });
  await sendCase('A-denied-with-zero-submissions-and-zero-B-requests', { account: 'A', threadId: '91', message: 'A cannot reply here.',
    expected: replyResult({ status: 'not_submitted', reason: 'refused' }, 'A', '91'), isError: true, requests: [status('A'), form('A', '91', false)] });
  await sendCase('B-can-reply-when-deliberately-selected', { account: 'B', threadId: '91', message: 'B has access here.',
    plan: { outcome: 'published', postId: '9102' }, expected: replyResult({ status: 'published', postURL: exact('91', '9102') }, 'B', '91'),
    requests: [...signIn('B'), form('B', '91'), submit('B', '91', 'published', '9102')] });
  await sendCase('response-lost-while-MCP-remains-connected', { account: 'A', threadId: '90', message: 'A separate interrupted observation.',
    plan: { outcome: 'accepted-response-dropped', postId: '9004' }, expected: replyResult({ status: 'unknown' }, 'A', '90'), isError: true,
    faultPoint: 'forum stores the reply and drops the HTTP connection before sending its acknowledgement',
    requests: [status('A'), form('A', '90'), submit('A', '90', 'accepted-response-dropped', '9004')] });

  const interruptedDraft = 'The rain gauge was empty at sunrise.';
  const interruptedInput = selected('A', '92');
  const noReceipt = { outcome: 'connection-lost', status: 'unknown', receiptReceived: false };
  const interruptedResult = await runCase('MCP-killed-after-acceptance-before-original-harness-receipt', interruptedInput,
    [status('A'), form('A', '92'), submit('A', '92', 'accepted-response-held', '9202')], noReceipt, async () => {
      const activeHarness = harness;
      assert(activeHarness);
      const acceptance = fixture.expectReply({ message: interruptedDraft, outcome: 'accepted-response-held', postId: '9202' });
      return interruptAfterAcceptance({ harness: activeHarness, acceptance,
        send: () => activeHarness.call('reply_to_thread', { ...interruptedInput, message: interruptedDraft }) });
    }, 'forum stores post 9202, holds the HTTP response, then the test sends SIGKILL to the MCP child');
  await runCase('restart-without-automatic-resend', {}, [],
    { outcome: 'connected', replyAndReadAvailable: true, sendHistoryTools: 0 }, async () => {
      await closeHarness();
      await launch('H1-restart');
      assert(harness);
      const { tools } = await harness.listTools();
      const names = tools.map(({ name }) => name);
      return { outcome: 'connected',
        replyAndReadAvailable: names.includes('reply_to_thread') && names.includes('read_forum_thread'),
        sendHistoryTools: names.filter((name) => /receipt|draft|send_history|uncertain_reply/.test(name)).length };
    });

  const inspection = { account: 'A', url: `${forum.origin}/forum.php?mod=viewthread&tid=92` };
  const post = (id: string, authorId: string, text: string) => ({ id, authorId, content: [{ kind: 'text', text }], url: exact('92', id) });
  const opening = post('9201', '303', 'A fictional opening post.');
  const matching = post('9202', '101', interruptedDraft);
  type Post = ReturnType<typeof post>;
  const view = (posts: Post[]) => ({ status: 'ok', ...accountFields('A'), thread: { id: '92', title: 'Fictional weather log',
    pages: { current: '1', links: [], total: '1' }, target: null, posts } });
  function inspectionFacts(posts: Post[], matchingPostIds: string[]) {
    return { outcome: 'thread-read', account: 'A', threadId: '92', visiblePostIds: posts.map(({ id }) => id),
      matchingPostIds, originalSend: noReceipt };
  }
  const inspect = (posts: Post[]) => async () => {
    assert(harness);
    const reply = observeToolResult(await harness.call('read_forum_thread', inspection), view(posts));
    if (reply.outcome !== 'tool-result') return reply;
    // The harness comparison checks the full public result against this exact view.
    const actual = posts;
    return { ...inspectionFacts(actual, actual.filter(({ authorId, content }) =>
      authorId === '101' && content.some(({ text }) => text === interruptedDraft)).map(({ id }) => id)), originalSend: interruptedResult };
  };
  const visible = [opening, matching];
  await runCase('read-as-A-finds-matching-text-without-a-receipt', inspection,
    [...signIn('A'), request('thread-read', 'A', { threadId: '92', postIds: ['9201', '9202'] })],
    inspectionFacts(visible, ['9202']), inspect(visible));
  fixture.hidePost('9202');
  await runCase('read-as-A-finds-no-match-without-changing-attempt-outcome', inspection,
    [status('A'), request('thread-read', 'A', { threadId: '92', postIds: ['9201'] })],
    inspectionFacts([opening], []), inspect([opening]), 'forum stops showing the previously accepted reply');
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.acceptedReplies = fixture.snapshot();
  await closeHarness();
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
report.fixture.expectedAcceptedReplies = [
  { threadId: '90', postId: '9002', authorId: '101', visible: true },
  { threadId: '90', postId: '9003', authorId: '101', visible: false },
  { threadId: '91', postId: '9102', authorId: '202', visible: true },
  { threadId: '90', postId: '9004', authorId: '101', visible: true },
  { threadId: '92', postId: '9202', authorId: '101', visible: false },
];
report.verdict = report.cases.length === 12 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.expectedAcceptedReplies, report.fixture.acceptedReplies) &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const json = JSON.stringify(report, null, 2);
await writeFile(reportPath, `${forum ? json.replaceAll(forum.origin, 'https://fictional-forum.invalid') : json}\n`);
console.log(`Ticket #22 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
