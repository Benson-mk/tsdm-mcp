import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mjs';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mjs';
import { createFavoritesFixture, initialFavorites } from './favorites-forum.mjs';

const reportPath = 'artifacts/ticket-21.json';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const sdk = JSON.parse(await readFile('node_modules/tsdm-sdk/package.json', 'utf8'));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const report = {
  ticket: 21,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { sha256: await hash('./favorites-forum.mjs'), sharedForumSha256: await hash('./forum.mjs'),
    discoverySha256: await hash('./discovery-forum.mjs'), reset: { favorites: initialFavorites,
      accounts: { A: { uid: '101' }, B: { uid: '202' } }, approvals: { H1: ['A', 'B'] }, signedInSessions: 0 } },
  cases: [],
};
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-favorites-'));
const fixture = createFavoritesFixture();
let forum;
let pool;
let harness;
const request = (operation, actor, facts = {}) => ({
  operation, method: ['login-submit', 'favorite-save'].includes(operation) ? 'POST' : 'GET', actor, ...facts,
});
const status = (actor) => request('status', actor, { identity: actor });
const signIn = (actor) => [status('guest'), request('login-form', 'guest'), request('login-submit', actor), status(actor)];
const form = (actor, kind, targetId, existing = false) => request('favorite-form', actor, { kind, targetId, existing });
const write = (actor, kind, targetId, effect = 'stored') => request('favorite-save', actor, { kind, targetId, effect });
const page = (actor, kind, page, ...targetIds) => request('favorites-page', actor, { kind, page, targetIds });
const counts = (requests) => ({
  total: requests.length,
  asA: requests.filter(({ actor }) => actor === 'A').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  saveSubmissions: requests.filter(({ operation }) => operation === 'favorite-save').length,
  savesStored: requests.filter(({ operation, effect }) => operation === 'favorite-save' && effect.startsWith('stored')).length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
});
const result = (data, isError = false) => ({ outcome: 'tool-result', isError, data });
const accountResult = (account, status = 'ok') => ({ status, account, uid: account === 'A' ? '101' : '202' });
const favorite = (recordId, targetId, title, url) => ({ recordId, targetId, title, url });
const listResult = (account, kind, page, nextPage, items) => ({ ...accountResult(account), kind, page, nextPage, items });
const saveResult = (account, kind, targetId, status, recordId) => ({
  ...accountResult(account, status), kind, targetId, ...(recordId && { recordId }),
});
const inspection = (account, targetId, entry) => ({
  ...accountResult(account), kind: 'thread', targetId, present: Boolean(entry), ...(entry && { favorite: entry }),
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
const tool = (name, input, expected, isError = false) => async () => input
  ? observeToolResult(await harness.call(name, input), expected, isError)
  : { outcome: 'missing-prior-result' };
async function runCase(id, input, orderedRequests, harnessResult, invoke, faultPoint = null) {
  const start = forum.requests.length;
  let result;
  try { result = await invoke(); } catch { result = { outcome: 'harness-call-failed' }; }
  const expected = { orderedRequests, counts: counts(orderedRequests), harnessResult };
  const observedRequests = forum.requests.slice(start);
  const observed = { orderedRequests: observedRequests, counts: counts(observedRequests), harnessResult: result };
  report.cases.push({ id, harness: 'H1', input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return result.data;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute, statusFields: { forms: ['favorite'] } });
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  await launch('H1');

  const boardURL = `${forum.origin}/forum.php?mod=forumdisplay&fid=7`;
  const threadURL = `${forum.origin}/forum.php?mod=viewthread&tid=42`;
  const boardFavorite = favorite('701', '7', 'Night sky', boardURL);
  const saveBoard = { account: 'A', kind: 'forum', targetId: '7' };
  const boardAdded = saveResult('A', 'forum', '7', 'added', '701');
  await runCase('save-board-as-A', saveBoard, [
    ...signIn('A'), status('A'), form('A', 'forum', '7'), status('A'), write('A', 'forum', '7'), status('A'), page('A', 'forum', 1, '7'),
  ], result(boardAdded), tool('save_forum_favorite', saveBoard, boardAdded));

  const boardListInput = { account: 'A', kind: 'forum' };
  const listedBoard = listResult('A', 'forum', 1, null, [boardFavorite]);
  const boardList = await runCase('list-A-board-favorites', boardListInput, [status('A'), page('A', 'forum', 1, '7')],
    result(listedBoard), tool('list_forum_favorites', boardListInput, listedBoard));
  const reopenBoardInput = boardList && { account: 'A', url: boardList.items[0].url };
  const reopenedBoard = { ...accountResult('A'), board: { id: '7', title: 'Night sky',
    pages: { current: '1', links: [{ label: '2', url: `${boardURL}&page=2` }], total: '2' },
    threads: [{ id: '40', label: 'Cloud cover', url: `${forum.origin}/forum.php?mod=viewthread&tid=40` }] } };
  await runCase('reopen-board-from-A-favorites', reopenBoardInput ?? null, [status('A'), request('board-page', 'A', { boardId: '7', page: 1 })],
    result(reopenedBoard), tool('read_forum_board', reopenBoardInput, reopenedBoard));

  const saveThread = { account: 'A', kind: 'thread', targetId: '42' };
  const threadAdded = saveResult('A', 'thread', '42', 'added', '4201');
  await runCase('save-thread-as-A', saveThread, [
    status('A'), status('A'), form('A', 'thread', '42'), status('A'), write('A', 'thread', '42'), status('A'),
    page('A', 'thread', 1, '40'), page('A', 'thread', 2, '42'),
  ], result(threadAdded), tool('save_forum_favorite', saveThread, threadAdded));

  const threadListInput = { account: 'A', kind: 'thread' };
  const firstPage = listResult('A', 'thread', 1, 2,
    [favorite('4001', '40', 'Cloud cover', `${forum.origin}/forum.php?mod=viewthread&tid=40`)]);
  const threadList = await runCase('list-A-thread-favorites', threadListInput, [status('A'), page('A', 'thread', 1, '40')],
    result(firstPage), tool('list_forum_favorites', threadListInput, firstPage));
  const aThreadFavorite = favorite('4201', '42', 'Fictional stargazing', threadURL);
  const secondPageInput = threadList && { ...threadListInput, page: threadList.nextPage };
  const secondPage = listResult('A', 'thread', 2, null, [aThreadFavorite]);
  const targetPage = await runCase('follow-A-thread-favorites-page-two', secondPageInput ?? null, [status('A'), page('A', 'thread', 2, '42')],
    result(secondPage), tool('list_forum_favorites', secondPageInput, secondPage));
  const reopenThreadInput = targetPage && { account: 'A', url: targetPage.items[0].url };
  const reopenedThread = { ...accountResult('A'), thread: { id: '42', title: 'Fictional stargazing',
    pages: { current: '1', links: [{ label: '2', url: `${threadURL}&page=2` }], total: '2' }, target: null,
    posts: [{ id: '101', authorId: '222', content: [{ kind: 'text', text: 'Opening discussion.' }],
      url: `${forum.origin}/forum.php?mod=redirect&goto=findpost&ptid=42&pid=101` }] } };
  await runCase('reopen-thread-from-A-favorites', reopenThreadInput ?? null,
    [status('A'), request('thread-page', 'A', { threadId: '42', requestedPage: 1, servedPage: 1 })],
    result(reopenedThread), tool('read_forum_thread', reopenThreadInput, reopenedThread));

  const duplicate = saveResult('A', 'thread', '42', 'already-saved', '4201');
  await runCase('already-saved-distinguished-with-zero-save-posts', saveThread, [
    status('A'), status('A'), form('A', 'thread', '42', true), page('A', 'thread', 1, '40'), page('A', 'thread', 2, '42'),
  ], result(duplicate), tool('save_forum_favorite', saveThread, duplicate));

  const bThreadInput = { account: 'B', kind: 'thread' };
  const bThreadList = listResult('B', 'thread', 1, null, [favorite('5202', '42', 'Fictional stargazing', threadURL)]);
  await runCase('B-keeps-its-own-record-for-the-same-thread', bThreadInput, [...signIn('B'), page('B', 'thread', 1, '42')],
    result(bThreadList), tool('list_forum_favorites', bThreadInput, bThreadList));
  const bBoardInput = { account: 'B', kind: 'forum' };
  const bBoardList = listResult('B', 'forum', 1, null, []);
  await runCase('A-board-save-does-not-appear-in-B-list', bBoardInput, [status('B'), page('B', 'forum', 1)],
    result(bBoardList), tool('list_forum_favorites', bBoardInput, bBoardList));

  const lostSave = { account: 'A', kind: 'thread', targetId: '43' };
  fixture.dropNextSaveResponse();
  const uncertain = saveResult('A', 'thread', '43', 'uncertain');
  await runCase('lost-save-response-leaves-initiating-attempt-uncertain', lostSave, [
    status('A'), status('A'), form('A', 'thread', '43'), status('A'), write('A', 'thread', '43', 'stored-response-dropped'),
  ], result(uncertain, true), tool('save_forum_favorite', lostSave, uncertain, true), 'forum stores the favorite, then closes the connection before sending its acknowledgement');

  await runCase('restart-without-repeating-the-save', {}, [], { outcome: 'connected' }, async () => {
    await closeHarness();
    await launch('H1-restart');
    return { outcome: 'connected' };
  });
  const nowPresent = inspection('A', '43',
    favorite('4301', '43', 'Meridian notes', `${forum.origin}/forum.php?mod=viewthread&tid=43`));
  await runCase('inspect-A-current-favorite-after-restart', lostSave, [
    ...signIn('A'), page('A', 'thread', 1, '40'), page('A', 'thread', 2, '42'), page('A', 'thread', 3, '43'),
  ], result(nowPresent), tool('inspect_forum_favorite', lostSave, nowPresent));
  const bInspectInput = { ...lostSave, account: 'B' };
  const bAbsent = inspection('B', '43');
  await runCase('B-still-lacks-A-interrupted-favorite', bInspectInput, [...signIn('B'), page('B', 'thread', 1, '42')],
    result(bAbsent), tool('inspect_forum_favorite', bInspectInput, bAbsent));
  const missingInput = { ...lostSave, targetId: '99' };
  const missing = inspection('A', '99');
  await runCase('reported-absence-requires-a-complete-list', missingInput, [
    status('A'), page('A', 'thread', 1, '40'), page('A', 'thread', 2, '42'), page('A', 'thread', 3, '43'),
  ], result(missing), tool('inspect_forum_favorite', missingInput, missing));

  fixture.limitNextThreadContinuation();
  const limited = saveResult('A', 'thread', '99', 'limited');
  await runCase('partial-list-does-not-establish-absence', missingInput, [
    status('A'), page('A', 'thread', 1, '40'), request('favorites-limited', 'A', { kind: 'thread', page: 2 }),
  ], result(limited, true), tool('inspect_forum_favorite', missingInput, limited, true), 'page two returns HTTP 429');
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.finalFavorites = fixture.snapshot();
  await closeHarness();
  if (forum) await forum.close();
  await rm(directory, { recursive: true, force: true });
}
report.fixture.expectedFinalFavorites = {
  A: { forum: [{ recordId: '701', targetId: '7' }], thread: [
    { recordId: '4001', targetId: '40' }, { recordId: '4201', targetId: '42' }, { recordId: '4301', targetId: '43' },
  ] },
  B: { forum: [], thread: [{ recordId: '5202', targetId: '42' }] },
};
report.verdict = report.cases.length === 16 && !report.setupFailure && !report.unexpectedStderr &&
  isDeepStrictEqual(report.fixture.expectedFinalFavorites, report.fixture.finalFavorites) &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const json = JSON.stringify(report, null, 2);
await writeFile(reportPath, `${forum ? json.replaceAll(forum.origin, 'https://fictional-forum.invalid') : json}\n`);
console.log(`Ticket #21 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
