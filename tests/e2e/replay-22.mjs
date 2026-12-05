import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createReplyFixture, initialThreads } from './reply-forum.mjs';
import { interruptAfterAcceptance } from './send-interruption.mjs';

const reportPath = 'artifacts/ticket-22.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const report = {
  ticket: 22,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./reply-forum.mjs'), sharedForumSha256: await hash('./forum.mts'),
    reset: { threads: initialThreads, accounts: { A: { uid: '101' }, B: { uid: '202' } },
      approvals: { H1: ['A', 'B'] }, acceptedReplies: 0, signedInSessions: 0 } },
  cases: [],
};
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-replies-'));
const fixture = createReplyFixture();
let forum;
let pool;
let harness;

const request = (operation, actor, facts = {}) => ({
  operation, method: ['login-submit', 'reply-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts,
});
const status = (actor) => request('status', actor, { identity: actor });
const signIn = (actor) => [status('guest'), request('login-form', 'guest'), request('login-submit', actor), status(actor)];
const form = (actor, threadId, allowed = true) => request('reply-form', actor, { boardId: '2', threadId, allowed });
const submit = (actor, threadId, effect, postId) => request('reply-submit', actor, { boardId: '2', threadId,
  messageMatches: true, effect, ...(postId && { postId }) });
const counts = (requests) => ({
  total: requests.length,
  asA: requests.filter(({ actor }) => actor === 'A').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  replySubmissions: requests.filter(({ operation }) => operation === 'reply-submit').length,
  acceptedReplies: requests.filter(({ operation, postId }) => operation === 'reply-submit' && postId).length,
  unexpected: requests.filter(({ operation, effect }) => ['unexpected', 'fixture-error'].includes(operation) || effect === 'invalid-request').length,
});
const toolResult = (data, isError = false) => ({ outcome: 'tool-result', isError, data });
const accountFields = (account) => account ? { account, uid: account === 'A' ? '101' : '202' } : {};
const replyResult = (status, account, threadId, evidence = {}, verified = true) => ({
  status, ...(verified ? accountFields(account) : account && { account }), boardId: '2', threadId, ...evidence,
});

async function launch(name) {
  harness = await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: report.fixture.reset.approvals.H1 });
}
async function closeHarness() {
  if (!harness) return;
  await harness.close();
  if (harness.stderrBytes()) report.unexpectedStderr = true;
  harness = undefined;
}
const callReply = (input, expected, isError = false) => async () =>
  observeToolResult(await harness.call('reply_to_thread', input), expected, isError);
async function runCase(id, input, orderedRequests, harnessResult, invoke, faultPoint = null) {
  const start = forum.requests.length;
  let result;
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

  const exact = (threadId, postId) => `${forum.origin}/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`;
  const selected = (account, threadId) => ({ ...(account && { account }), boardId: '2', threadId });
  async function sendCase(id, { account, threadId, message, outcome, postId, expected, isError = false, requests, faultPoint }) {
    const selection = selected(account, threadId);
    if (outcome) fixture.expectReply({ message, outcome, postId });
    return runCase(id, selection, requests, toolResult(expected, isError),
      callReply({ ...selection, message }, expected, isError), faultPoint);
  }

  await sendCase('published-with-exact-permalink', { account: 'A', threadId: '90', message: 'A clear sky after dusk.',
    outcome: 'published', postId: '9002', expected: replyResult('published', 'A', '90', { postURL: exact('90', '9002') }),
    requests: [...signIn('A'), form('A', '90'), submit('A', '90', 'published', '9002')] });
  await sendCase('moderation-acknowledged-without-a-public-permalink', { account: 'A', threadId: '90',
    message: 'An observation for review.', outcome: 'moderation', postId: '9003', expected: replyResult('moderation', 'A', '90'),
    requests: [status('A'), form('A', '90'), submit('A', '90', 'moderation', '9003')] });
  await sendCase('forum-refuses-one-dispatched-reply', { account: 'A', threadId: '90', message: 'This reply hits the posting limit.',
    outcome: 'refused', expected: replyResult('refused', 'A', '90'), isError: true,
    requests: [status('A'), form('A', '90'), submit('A', '90', 'refused')] });
  await sendCase('missing-account-stops-before-forum-requests', { threadId: '90', message: 'A deliberate draft without a selection.',
    expected: replyResult('not_submitted', undefined, '90', { reason: 'account_required' }, false), isError: true, requests: [] });
  await sendCase('empty-draft-stops-before-opening-a-form', { account: 'A', threadId: '90', message: '  ',
    expected: replyResult('not_submitted', 'A', '90', { reason: 'empty_message' }), isError: true, requests: [status('A')] });
  await sendCase('A-denied-with-zero-submissions-and-zero-B-requests', { account: 'A', threadId: '91', message: 'A cannot reply here.',
    expected: replyResult('not_submitted', 'A', '91', { reason: 'refused' }), isError: true, requests: [status('A'), form('A', '91', false)] });
  await sendCase('B-can-reply-when-deliberately-selected', { account: 'B', threadId: '91', message: 'B has access here.',
    outcome: 'published', postId: '9102', expected: replyResult('published', 'B', '91', { postURL: exact('91', '9102') }),
    requests: [...signIn('B'), form('B', '91'), submit('B', '91', 'published', '9102')] });
  await sendCase('response-lost-while-MCP-remains-connected', { account: 'A', threadId: '90', message: 'A separate interrupted observation.',
    outcome: 'accepted-response-dropped', postId: '9004', expected: replyResult('unknown', 'A', '90'), isError: true,
    faultPoint: 'forum stores the reply and drops the HTTP connection before sending its acknowledgement',
    requests: [status('A'), form('A', '90'), submit('A', '90', 'accepted-response-dropped', '9004')] });

  const interruptedDraft = 'The rain gauge was empty at sunrise.';
  const interruptedInput = selected('A', '92');
  const noReceipt = { outcome: 'connection-lost', status: 'unknown', receiptReceived: false };
  const interruptedResult = await runCase('MCP-killed-after-acceptance-before-original-harness-receipt', interruptedInput,
    [status('A'), form('A', '92'), submit('A', '92', 'accepted-response-held', '9202')], noReceipt, async () => {
      const acceptance = fixture.expectReply({ message: interruptedDraft, outcome: 'accepted-response-held', postId: '9202' });
      return interruptAfterAcceptance({ harness, acceptance,
        send: () => harness.call('reply_to_thread', { ...interruptedInput, message: interruptedDraft }) });
    }, 'forum stores post 9202, holds the HTTP response, then the test sends SIGKILL to the MCP child');
  await runCase('restart-without-automatic-resend', {}, [],
    { outcome: 'connected', replyAndReadAvailable: true, sendHistoryTools: 0 }, async () => {
      await closeHarness();
      await launch('H1-restart');
      const { tools } = await harness.listTools();
      const names = tools.map(({ name }) => name);
      return { outcome: 'connected',
        replyAndReadAvailable: names.includes('reply_to_thread') && names.includes('read_forum_thread'),
        sendHistoryTools: names.filter((name) => /receipt|draft|send_history|uncertain_reply/.test(name)).length };
    });

  const inspection = { account: 'A', url: `${forum.origin}/forum.php?mod=viewthread&tid=92` };
  const post = (id, authorId, text) => ({ id, authorId, content: [{ kind: 'text', text }], url: exact('92', id) });
  const opening = post('9201', '303', 'A fictional opening post.');
  const matching = post('9202', '101', interruptedDraft);
  const view = (posts) => ({ status: 'ok', ...accountFields('A'), thread: { id: '92', title: 'Fictional weather log',
    pages: { current: '1', links: [], total: '1' }, target: null, posts } });
  function inspectionFacts(posts, matchingPostIds) {
    return { outcome: 'thread-read', account: 'A', threadId: '92', visiblePostIds: posts.map(({ id }) => id),
      matchingPostIds, originalSend: noReceipt };
  }
  const inspect = (posts) => async () => {
    const reply = observeToolResult(await harness.call('read_forum_thread', inspection), view(posts));
    if (reply.outcome !== 'tool-result') return reply;
    const actual = reply.data.thread.posts;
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
