import { lockSchema, sdkSchema } from './qualification-schema.mts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ForumLink, Pagination } from 'tsdm-sdk';
import { startForum, type ForumRequest, type FixtureAccount } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createDiscoveryFixture, discoveryState } from './discovery-forum.mts';

type Payload = Record<string, unknown>;
type Observation<Data extends Payload> = { outcome: 'tool-result'; isError: boolean; data: Data } | {
  outcome: 'missing-prior-result' | 'harness-call-failed' | 'unexpected-tool-result' | 'connection-lost-without-result' | 'connected';
};
type Evidence = { orderedRequests: ForumRequest[]; counts: ReturnType<typeof counts>; harnessResult: Observation<Payload> };
type ReplayCase = { id: string; harness: 'H1'; input: Payload; faultPoint: string | null; expected: Evidence; observed: Evidence; verdict: 'pass' | 'fail' };

const reportPath = 'artifacts/ticket-20.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const sdk = sdkSchema.parse(JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8')));
const lock = lockSchema.parse(JSON.parse(await readFile('package-lock.json', 'utf8')));
const report = {
  ticket: 20,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { files: { 'qualification-schema.mts': await hash('./qualification-schema.mts'),
    'discovery-forum.mts': await hash('./discovery-forum.mts'),
    'replay-20.mts': await hash('./replay-20.mts'), 'forum.mts': await hash('./forum.mts'), 'harness.mts': await hash('./harness.mts') },
    reset: { ...discoveryState, accounts: { A: { uid: '101' }, B: { uid: '202' } }, approvals: { H1: ['A', 'B'] }, signedInSessions: 0 } },
};
const cases: ReplayCase[] = [];
let setupFailure: string | undefined;
let unexpectedStderr: true | undefined;
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-discovery-'));
const fixture = createDiscoveryFixture();
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
let pool: string;
let origin: string;
const request = (operation: string, actor: FixtureAccount | 'guest', facts: Payload = {}): ForumRequest => ({
  operation, method: operation === 'login-submit' ? 'POST' : 'GET', actor, ...facts,
});
const requestsForLogin = (actor: FixtureAccount) => [
  request('status', 'guest', { identity: 'guest' }), request('login-form', 'guest'),
  request('login-submit', actor), request('status', actor, { identity: actor }),
];
const status = (actor: FixtureAccount) => request('status', actor, { identity: actor });
function counts(requests: readonly ForumRequest[]) {
  return {
    total: requests.length,
    asB: requests.filter(({ actor }) => actor === 'B').length,
    searchSubmissions: requests.filter(({ operation }) => operation === 'search-submit').length,
    loginSubmissions: requests.filter(({ operation }) => operation === 'login-submit').length,
    otherPosts: requests.filter(({ method, operation }) => method === 'POST' && operation !== 'login-submit').length,
    unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
  };
}
const toolResult = <Data extends Payload,>(data: Data, isError = false): Observation<Data> => ({ outcome: 'tool-result', isError, data });
const found = <View extends Payload,>(view: View, account: FixtureAccount = 'A') =>
  ({ status: 'ok', account, uid: account === 'A' ? '101' : '202', ...view });
const boardURL = (page = '') => `${origin}/forum.php?mod=forumdisplay&fid=7${page ? `&page=${page}` : ''}`;
const threadURL = (id = '42', page = '') => `${origin}/forum.php?mod=viewthread&tid=${id}${page ? `&page=${page}` : ''}`;
const searchURL = (page = '') => `${origin}/search.php?mod=forum&searchid=8&orderby=lastpost&ascdesc=desc&searchsubmit=yes${page ? `&page=${page}` : ''}`;
const exactURL = (id: string, pid: string) => `${origin}/forum.php?mod=redirect&goto=findpost&ptid=${id}&pid=${pid}`;
const pageLinks = (page: string, total: string, next?: ForumLink): Pagination => ({ current: page, links: next ? [next] : [], total });
const link = (label: string, url: string) => ({ label, url });
const discussion = (id: string, label: string) => ({ id, label, url: threadURL(id) });
const post = (threadId: string, id: string, text: string) => ({ id, authorId: '222', content: [{ kind: 'text', text }], url: exactURL(threadId, id) });
const noInput = { outcome: 'missing-prior-result' } as const;

async function runCase<Data extends Payload>(id: string, input: Payload, expectedRequests: ForumRequest[],
  expectedResult: Observation<Data>, invoke: () => Promise<Observation<Data>>, faultPoint: string | null = null) {
  if (!forum) throw new Error('Fictional forum has not started');
  const start = forum.requests.length;
  let result: Observation<Data>;
  try { result = await invoke(); } catch { result = { outcome: 'harness-call-failed' }; }
  const orderedRequests = forum.requests.slice(start);
  const expected = { orderedRequests: expectedRequests, counts: counts(expectedRequests), harnessResult: expectedResult };
  const observed = { orderedRequests, counts: counts(orderedRequests), harnessResult: result };
  cases.push({ id, harness: 'H1', input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return 'data' in result ? result.data : undefined;
}

const call = <Data extends Payload,>(tool: string, input: Payload | '' | undefined, expected: Data, isError = false) =>
  async (): Promise<Observation<Data>> => {
    if (!input) return noInput;
    if (!harness) return { outcome: 'harness-call-failed' };
    const received = await harness.call(tool, input);
    return observeToolResult(received, expected, isError).outcome === 'tool-result'
      ? toolResult(expected, isError) : { outcome: 'unexpected-tool-result' };
  };
async function launch(name: string) {
  if (!forum) throw new Error('Fictional forum has not started');
  harness = await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: report.fixture.reset.approvals.H1 });
}
async function closeHarness() {
  if (!harness) return;
  await harness.close();
  if (harness.stderrBytes() > 0) unexpectedStderr = true;
  harness = undefined;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute });
  origin = forum.origin;
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  await launch('H1');

  const account = 'A';
  const board1 = found({ board: { id: '7', title: 'Night sky', pages: pageLinks('1', '2', link('2', boardURL('2'))),
    threads: [discussion('40', 'Cloud cover')] } });
  const board2 = found({ board: { id: '7', title: 'Night sky', pages: pageLinks('2', '2', link('1', boardURL('1'))),
    threads: [discussion('42', 'Fictional stargazing')] } });
  const firstBoard = await runCase('browse-board-first-page', { account, url: boardURL() }, [
    ...requestsForLogin(account), request('board-page', account, { boardId: '7', page: 1 }),
  ], toolResult(board1), call('read_forum_board', { account, url: boardURL() }, board1));
  const nextBoard = firstBoard?.board.pages.links[0]?.url;
  await runCase('follow-board-page-two', { account, url: nextBoard ?? null }, [
    status(account), request('board-page', account, { boardId: '7', page: 2 }),
  ], toolResult(board2), call('read_forum_board', nextBoard && { account, url: nextBoard }, board2));

  const keyword = 'fixture skies';
  const search1 = found({ search: { count: 2, rows: [{ ...discussion('40', 'Cloud cover'), postId: null }],
    position: { account, uid: '101', searchId: '8', sourceURL: searchURL(),
      pages: pageLinks('1', '2', { url: searchURL('2'), label: '2' }), nextURL: searchURL('2') } } });
  const search2 = found({ search: { count: 2, rows: [{ ...discussion('42', 'Fictional stargazing'), postId: null }],
    position: { account, uid: '101', searchId: '8', sourceURL: searchURL('2'),
      pages: pageLinks('2', '2', { url: searchURL('1'), label: '1' }), nextURL: null } } });
  const searched = await runCase('start-deliberate-search', { account, keyword }, [
    status(account), request('search-submit', account, { searchId: '8' }),
    request('search-page', account, { searchId: '8', page: 1 }),
  ], toolResult(search1), call('search_forum', { account, keyword }, search1));
  const position = searched?.search.position;
  const nextSearch = await runCase('continue-offered-search-page', { account, position: position ?? null }, [
    status(account), request('search-page', account, { searchId: '8', page: 2 }),
  ], toolResult(search2), call('continue_forum_search', position && { account, position }, search2));

  const threadPage = (page: string, posts: ReturnType<typeof post>[], target: string | null = null) => found({ thread: { id: '42', title: 'Fictional stargazing',
    pages: pageLinks(page, '2', link(page === '1' ? '2' : '1', threadURL('42', page === '1' ? '2' : '1'))), target, posts } });
  const firstThread = threadPage('1', [post('42', '101', 'Opening discussion.')]);
  const secondPosts = [post('42', '202', 'The south gate was closed.'), post('42', '203', 'The telescope was beside the north gate.')];
  const secondThread = threadPage('2', secondPosts);
  const threadRequest = (requestedPage: number, servedPage = requestedPage) => request('thread-page', account, { threadId: '42', requestedPage, servedPage });
  const selectedThreadURL = nextSearch?.search.rows[0]?.url;
  const opened = await runCase('read-selected-discussion', { account, url: selectedThreadURL ?? null }, [
    status(account), threadRequest(1),
  ], toolResult(firstThread), call('read_forum_thread', selectedThreadURL && { account, url: selectedThreadURL }, firstThread));
  const savedPage = opened?.thread.pages.links[0]?.url;
  const later = await runCase('follow-thread-to-later-posts', { account, url: savedPage ?? null }, [
    status(account), threadRequest(2),
  ], toolResult(secondThread), call('read_forum_thread', savedPage && { account, url: savedPage }, secondThread));
  const citation = later?.thread.posts.find(({ id }) => id === '203')?.url;
  const findPostRequest = (redirectThreadId = '42') => request('find-post', account, { threadId: '42', postId: '203', redirectThreadId });
  const exact = threadPage('2', secondPosts, '203');
  await runCase('open-exact-post-citation', { account, url: citation ?? null }, [
    status(account), findPostRequest(), threadRequest(2),
  ], toolResult(exact), call('read_forum_thread', citation && { account, url: citation }, exact));
  const blockedRedirect = { status: 'document-navigation', account, uid: '101' };
  fixture.rejectNextPermalink();
  await runCase('reject-permalink-redirect-to-other-thread', { account, url: citation ?? null }, [
    status(account), findPostRequest('99'),
  ], toolResult(blockedRedirect, true), call('read_forum_thread', citation && { account, url: citation }, blockedRedirect, true),
  'findpost supplies Location for a different thread');

  const restricted = threadURL('99');
  const permission = { status: 'permission', account, uid: '101' };
  await runCase('A-denied-and-B-never-requested', { account, url: restricted }, [
    status(account), request('thread-denied', account, { threadId: '99' }),
  ], toolResult(permission, true), call('read_forum_thread', { account, url: restricted }, permission, true));
  const allowedB = found({ thread: { id: '99', title: 'Restricted observing group', pages: pageLinks('1', '1'),
    target: null, posts: [post('99', '9901', 'Observer access confirmed.')] } }, 'B');
  await runCase('same-thread-accessible-when-B-explicitly-selected', { account: 'B', url: restricted }, [
    ...requestsForLogin('B'), request('thread-page', 'B', { threadId: '99', requestedPage: 1, servedPage: 1 }),
  ], toolResult(allowedB), call('read_forum_thread', { account: 'B', url: restricted }, allowedB));
  const wrongPosition = { status: 'invalid_search_position', account: 'B', uid: '202' };
  await runCase('search-position-stays-with-acting-account', { account: 'B', position: position ?? null }, [status('B')],
    toolResult(wrongPosition, true), call('continue_forum_search', position && { account: 'B', position }, wrongPosition, true));

  await runCase('interrupt-page-read-without-harness-receipt', { account, url: savedPage ?? null }, [
    status(account), request('thread-page-held', account, { threadId: '42', requestedPage: 2 }),
  ], { outcome: 'connection-lost-without-result' }, async () => {
    if (!savedPage) return noInput;
    if (!harness) return { outcome: 'harness-call-failed' };
    const observedDispatch = fixture.pauseNextThreadPage();
    const pending: Promise<Observation<Payload>> = harness.call('read_forum_thread', { account, url: savedPage }).then(
      () => ({ outcome: 'unexpected-tool-result' } as const), () => ({ outcome: 'connection-lost-without-result' } as const));
    const first = await Promise.race([observedDispatch.then(() => null), pending]);
    if (first) return first;
    await closeHarness();
    return pending;
  }, 'after the forum received the page GET and before it responded');

  const updatedText = 'The telescope moved to the east gate.';
  fixture.changeTargetText(updatedText);
  await runCase('restart-without-automatic-reads', {}, [], { outcome: 'connected' }, async () => {
    await closeHarness();
    await launch('H1-restart');
    return { outcome: 'connected' };
  }, 'forum changes post 203 while the MCP is stopped');
  const updated = threadPage('2', [secondPosts[0], post('42', '203', updatedText)]);
  await runCase('resume-saved-thread-position-shows-current-content', { account, url: savedPage ?? null }, [
    ...requestsForLogin(account), threadRequest(2),
  ], toolResult(updated), call('read_forum_thread', savedPage && { account, url: savedPage }, updated));
  const beyond = threadURL('42', '8');
  await runCase('fresh-read-reports-the-page-the-forum-served', { account, url: beyond }, [
    status(account), threadRequest(8, 2),
  ], toolResult(updated), call('read_forum_thread', { account, url: beyond }, updated));
  await runCase('resume-saved-search-without-resubmitting', { account, position: position ?? null }, [
    status(account), request('search-page', account, { searchId: '8', page: 2 }),
  ], toolResult(search2), call('continue_forum_search', position && { account, position }, search2));
} catch {
  setupFailure = 'fictional replay failed outside a tool call';
} finally {
  await closeHarness();
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const verdict = cases.length === 16 && !setupFailure && !unexpectedStderr &&
  cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const json = JSON.stringify({ ...report, cases, setupFailure, unexpectedStderr, verdict }, null, 2);
await writeFile(reportPath, `${forum ? json.replaceAll(forum.origin, 'https://fictional-forum.invalid') : json}\n`);
console.log(`Ticket #20 replay ${verdict}. Evidence written to ${reportPath}.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
