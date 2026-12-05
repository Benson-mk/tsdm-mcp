import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createAuthoringFixture, initialPosts } from './authoring-forum.mjs';
import { interruptAfterAcceptance } from './send-interruption.mjs';

const reportPath = 'artifacts/ticket-23.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const report = { ticket: 23, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./authoring-forum.mjs'), sharedForumSha256: await hash('./forum.mts'),
    reset: { boardId: '7', threadId: '42', authors: initialPosts.map(({ postId, authorId }) => ({ postId, authorId })),
      approvals: { H1: ['A', 'B'] }, accounts: { A: '101', B: '202' }, signedInSessions: 0 } }, cases: [] };
const fixture = createAuthoringFixture();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-authoring-'));
let forum;
let pool;
let harness;

const request = (operation, facts = {}, actor = 'A') => ({ operation,
  method: ['login-submit', 'authoring-submit'].includes(operation) ? 'POST' : 'GET', actor, ...facts });
const identity = request('status', { identity: 'A' });
const signIn = [request('status', { identity: 'guest' }, 'guest'), request('login-form', {}, 'guest'), request('login-submit'), identity];
const editor = (action, facts = {}) => request('editor', { action, boardId: '7', ...facts });
const submit = (action, effect, facts = {}) => request('authoring-submit', { action, boardId: '7', contentMatches: true, effect, ...facts });
const read = (threadId, ...postIds) => request('thread-read', { threadId, postIds });
const find = (postId) => request('find-post', { threadId: '42', postId });
const counts = (trace) => ({ total: trace.length, asB: trace.filter(({ actor }) => actor === 'B').length,
  submissions: trace.filter(({ operation }) => operation === 'authoring-submit').length,
  editors: trace.filter(({ operation }) => operation === 'editor').length,
  unexpected: trace.filter(({ operation, effect }) => ['unexpected', 'fixture-error'].includes(operation) || effect === 'invalid-request').length });
const expected = (status, target, details = {}) => ({ status, account: 'A', uid: '101', boardId: '7', ...target, ...details });
const resolved = (data, isError = false) => ({ outcome: 'tool-result', isError, data });

async function launch(name) {
  harness = await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: report.fixture.reset.approvals.H1 });
}
async function closeHarness() {
  if (!harness) return;
  await harness.close();
  if (harness.stderrBytes()) report.unexpectedStderr = true;
  harness = undefined;
}
async function runCase(id, input, trace, expectedResult, invoke, faultPoint = null) {
  const start = forum.requests.length;
  let result;
  try { result = await invoke(); } catch { result = { outcome: 'harness-call-failed' }; }
  const expected = { orderedRequests: trace, counts: counts(trace), harnessResult: expectedResult };
  const actual = forum.requests.slice(start);
  const observed = { orderedRequests: actual, counts: counts(actual), harnessResult: result };
  report.cases.push({ id, harness: 'H1', input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return result;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute });
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  await launch('H1');
  const exact = (threadId, postId) => `${forum.origin}/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`;
  const selection = { account: 'A', boardId: '7' };
  const start = 'start_forum_thread';
  async function sendCase(id, name, target, draft, trace, result, { plan, isError = false, faultPoint } = {}) {
    if (plan) fixture.plan({ ...draft, ...plan });
    const input = { ...selection, ...target };
    return runCase(id, input, trace, resolved(result, isError), async () =>
      observeToolResult(await harness.call(name, { ...input, ...draft }), result, isError), faultPoint);
  }

  const published = { threadId: '50', postId: '501' };
  await sendCase('new-thread-confirms-opening-post', start, {}, { subject: 'Night rounds', message: 'The telescope is ready for tonight.' },
    [...signIn, editor('newthread'), submit('newthread', 'published', published), read('50', '501')],
    expected('published', {}, { ...published, postURL: exact('50', '501') }), { plan: { effect: 'published', ...published } });
  await sendCase('new-thread-pending-moderation', start, {}, { subject: 'Moderated topic', message: 'This test topic is pending review.' },
    [identity, editor('newthread'), submit('newthread', 'moderation')], expected('moderation', {}), { plan: { effect: 'moderation' } });
  await sendCase('one-new-thread-submission-refused', start, {}, { subject: 'Limited topic', message: 'This test topic is refused.' },
    [identity, editor('newthread'), submit('newthread', 'refused')], expected('refused', {}), { plan: { effect: 'refused' }, isError: true });
  const dropped = { threadId: '51', postId: '511' };
  await sendCase('new-thread-unknown-after-HTTP-loss', start, {}, { subject: 'Overcast log', message: 'The clouds have thickened overnight.' },
    [identity, editor('newthread'), submit('newthread', 'accepted-response-dropped', dropped)], expected('unknown', {}),
    { plan: { effect: 'accepted-response-dropped', ...dropped }, isError: true, faultPoint: 'forum stores the thread and drops the HTTP response' });

  const quote = { threadId: '42', quotedPostId: '102' };
  const quotedResult = { threadId: '42', postId: '104', quotedPostId: '102', quoteMatches: true };
  await sendCase('quote-exact-B-reply-as-A', 'quote_forum_post', quote, { message: 'A will check the second star again.' },
    [identity, editor('reply', quote), submit('reply', 'published', quotedResult)], expected('published', quote, { postURL: exact('42', '104') }),
    { plan: { effect: 'published', threadId: '42', postId: '104' } });

  const edit = 'edit_own_forum_post';
  const first = { threadId: '42', postId: '101' };
  const openedPostIds = ['101', '102', '103', '104'];
  const editedOpening = 'A corrected the opening observation of Orion.';
  await sendCase('edit-own-opening-post-by-exact-id', edit, { ...first, kind: 'edit-first' }, { message: editedOpening },
    [identity, find('101'), read('42', ...openedPostIds), editor('edit', first), editor('edit', first),
      submit('edit', 'edited', first), read('42', ...openedPostIds)], expected('edited', first, { postURL: exact('42', '101') }),
    { plan: { effect: 'edited', ...first } });
  const reply = { threadId: '42', postId: '103' };
  const editedReply = 'A corrected the follow-up observation.';
  await sendCase('edit-own-reply-by-exact-id', edit, { ...reply, kind: 'edit-reply' }, { message: editedReply },
    [identity, find('103'), read('42', ...openedPostIds), editor('edit', reply), editor('edit', reply),
      submit('edit', 'edited', reply), read('42', ...openedPostIds)], expected('edited', reply, { postURL: exact('42', '103') }),
    { plan: { effect: 'edited', ...reply } });
  const otherPost = { threadId: '42', postId: '102' };
  await sendCase('A-cannot-edit-B-post', edit, { ...otherPost, kind: 'edit-reply' }, { message: 'A is barred from making this change.' },
    [identity, find('102'), read('42', ...openedPostIds)], expected('not_submitted', otherPost, { reason: 'not_post_author' }), { isError: true });
  report.fixture.currentContentChecks = {
    editedOpening: fixture.messageEquals('42', '101', editedOpening), editedReply: fixture.messageEquals('42', '103', editedReply),
    otherPostUnchanged: fixture.messageEquals('42', '102', initialPosts[1].message),
  };

  const interrupted = { threadId: '52', postId: '521' };
  const draft = { subject: 'Sunrise log', message: 'The northern sky brightened just before dawn.' };
  const noReceipt = { outcome: 'connection-lost', status: 'unknown', receiptReceived: false };
  await runCase('accepted-new-thread-MCP-killed-before-receipt', selection,
    [identity, editor('newthread'), submit('newthread', 'accepted-response-held', interrupted)], noReceipt, async () =>
      interruptAfterAcceptance({ harness, acceptance: fixture.plan({ ...draft, effect: 'accepted-response-held', ...interrupted }),
        send: () => harness.call(start, { ...selection, ...draft }) }), 'forum stores the new thread and holds its acknowledgement, then the MCP child is killed');
  await runCase('restart-with-zero-automatic-submissions', {}, [], { outcome: 'connected' }, async () => {
    await closeHarness();
    await launch('H1-restart');
    return { outcome: 'connected' };
  });
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.finalPosts = fixture.snapshot();
  await closeHarness();
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const finalPosts = [
  { threadId: '42', posts: [{ postId: '101', authorId: '101' }, { postId: '102', authorId: '202' }, { postId: '103', authorId: '101' }, { postId: '104', authorId: '101' }] },
  { threadId: '50', posts: [{ postId: '501', authorId: '101' }] },
  { threadId: '51', posts: [{ postId: '511', authorId: '101' }] },
  { threadId: '52', posts: [{ postId: '521', authorId: '101' }] },
];
report.fixture.expectedFinalPosts = finalPosts;
report.verdict = report.cases.length === 10 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.finalPosts, finalPosts) && Object.values(report.fixture.currentContentChecks ?? {}).length === 3 &&
  Object.values(report.fixture.currentContentChecks).every(Boolean) && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const json = JSON.stringify(report, null, 2);
await writeFile(reportPath, `${forum ? json.replaceAll(forum.origin, 'https://fictional-forum.invalid') : json}\n`);
console.log(`Ticket #23 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
