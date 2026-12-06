import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { startForum, type ForumRequest } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { createMemberActivityFixture } from './member-activity-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its package archive.');
const installed = dirname(dirname(await realpath(launcher)));
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const identity = {
  archiveSha256: await hash(archive),
  launcherSha256: await hash(launcher),
  sdk: {
    version: z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(installed, 'node_modules/tsdm-sdk/package.json'), 'utf8'))).version,
    entrySha256: await hash(join(installed, 'node_modules/tsdm-sdk/index.js')),
  },
  fixtures: Object.fromEntries(await Promise.all(['replay-56.mts', 'forum.mts', 'harness.mts', 'member-activity-forum.mts']
    .map(async (name) => [name, await hash(new URL(name, import.meta.url))]))),
};
const dictionary = z.record(z.string(), z.unknown());
const result = z.object({ status: z.string(), account: z.string(), uid: z.string(), search: dictionary.optional(),
  activity: dictionary.optional(), position: dictionary.optional() });
const keyword = 'fixture skies';
const searchQuery = { keyword, authorId: '202', boardIds: ['7', '8'], sinceSeconds: 86400,
  fullText: true, orderBy: 'replies', ascending: true };
const searchParameters = {
  srchtxt: keyword, srchuid: '202', srchfid: '7_8', srchfrom: '86400',
  srchtype: 'fulltext', orderby: 'replies', ascdesc: 'asc',
};
const quota = { A: 3, B: 3 };
let searchFault: 'keyword' | 'page' | 'fulltext' | 'redirect' | undefined;
const activityFixture = createMemberActivityFixture();
const initialListings = activityFixture.state();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-56-'));
const forum = await startForum(directory, { handleRoute(route) {
  const { request, url, uid, actor, response, answer, record } = route;
  if (url.pathname !== '/search.php') return activityFixture.handleRoute(route);
  if (request.method !== 'GET') return false;
  const query = url.searchParams;
  if (query.has('srchtxt') && (actor === 'A' || actor === 'B')) {
    quota[actor]--;
    record('search-submit', { parameters: Object.fromEntries(Object.keys(searchParameters).map((key) => [key, query.get(key)])) });
    response.writeHead(302, { Location: '/search.php?mod=forum&searchid=8&orderby=replies&ascdesc=asc&searchsubmit=yes' }).end();
    return true;
  }
  const searchId = query.get('searchid');
  if (!searchId) return false;
  const page = Number(query.get('page') ?? 1);
  const order = query.get('orderby');
  const direction = query.get('ascdesc');
  record('search-page', { searchId, page, order, direction });
  if (searchFault === 'redirect') {
    searchFault = undefined;
    response.writeHead(302, { Location: '/search.php?mod=forum&searchid=8&orderby=views&ascdesc=asc&searchsubmit=yes&page=2' }).end();
    return true;
  }
  const served = searchFault === 'page' ? 1 : page;
  answer({ ok: 1, uid: Number(uid), type: 'search', schema: 6, searchid: Number(searchId),
    keyword: searchFault === 'keyword' ? 'changed keyword' : keyword, fulltext: Number(searchFault !== 'fulltext'),
    orderby: order, ascdesc: direction, count: 2, page: served, pages: 2, has_next: Number(served === 1),
    threads: [{ tid: 40 + served, fid: 7, subject: `Fixture result ${served}` }] });
  searchFault = undefined;
  return true;
} });
const cases: { id: string; expected: unknown; observed: unknown; verdict: 'pass' | 'fail' }[] = [];
function evidence(id: string, expected: unknown, observed: unknown) {
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const identityCheck = (actor = 'A'): ForumRequest => ({ operation: 'status', method: 'GET', actor, identity: actor });
const get = (operation: string, facts: Record<string, unknown> = {}, actor = 'A'): ForumRequest => ({ operation, method: 'GET', actor, ...facts });
const login = (actor: string): ForumRequest[] => [identityCheck('guest'), get('login-form', {}, 'guest'),
  { operation: 'login-submit', method: 'POST', actor }, identityCheck(actor)];
const searchPage = (page: number) => get('search-page', { searchId: '8', page, order: 'replies', direction: 'asc' });
let harness: Harness | undefined;
let setupFailed = false;
let stderrBytes = 0;
try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  harness = await startHarness({ name: 'filtered-search', pool, approvals: ['A', 'B'], directory, certificate: forum.certificate });
  const client = harness;
  const { tools } = await client.listTools();
  evidence('search and continuation annotations', [false, true], ['search_forum', 'continue_forum_search']
    .map((name) => tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint ?? null));

  type Data = z.infer<typeof result>;
  async function run(id: string, name: string, args: Record<string, unknown>, requests: ForumRequest[], status: string,
    details?: unknown, project?: (data: Data) => unknown) {
    const cursor = forum.requests.length;
    const account = args.account ?? 'A';
    const uid = account === 'A' ? '101' : '202';
    let outcome: unknown = { status: 'call_failed' };
    let data: Data | undefined;
    try {
      const answer = await client.call(name, { account, ...args });
      const parsed = result.safeParse(answer.structuredContent);
      if (parsed.success) {
        data = parsed.data;
        let fields: unknown;
        if (project) {
          try { fields = project(data); } catch { fields = 'missing_expected_fields'; }
        }
        outcome = { status: data.status, account: data.account, uid: data.uid, isError: answer.isError ?? false,
          ...(project && { details: fields }), ...(status !== 'ok' && { hasRows: data.search !== undefined || data.activity !== undefined || data.position !== undefined }) };
      } else outcome = { status: 'missing_structured_result' };
    } catch { /* Do not record raw results or transport errors. */ }
    evidence(id, { outcome: { status, account, uid, isError: status !== 'ok', ...(project && { details }),
      ...(status !== 'ok' && { hasRows: false }) }, requests }, { outcome, requests: forum.requests.slice(cursor) });
    return data;
  }
  const positionOf = (data: Data | undefined) => dictionary.safeParse(data?.search?.position).data ?? {};
  const ids = (data: Data) => dictionary.array().parse(data.search?.rows).map(({ id }) => id);
  const search = await run('one search submission carries every filter', 'search_forum', searchQuery,
    [...login('A'), get('search-submit', { parameters: searchParameters }), searchPage(1)], 'ok',
    { ids: ['41'], fullText: true }, (data) => ({ ids: ids(data), fullText: data.search?.fullText }));
  const position = positionOf(search);
  await run('follow the returned filtered page', 'continue_forum_search', { position }, [identityCheck(), searchPage(2)], 'ok', ['42'], ids);
  await run('reject the position under another approved account', 'continue_forum_search', { position, account: 'B' }, login('B'), 'invalid_search_position');
  evidence('filtered position carries the submitted query and a proof', { query: searchQuery, proof: true },
    { query: position.query ?? null, proof: typeof position.proof === 'string' });
  await run('reject edited filtered criteria', 'continue_forum_search', { position: { ...position, query: { ...searchQuery, authorId: '101' } } },
    [identityCheck()], 'invalid_search_position');
  const original = dictionary.safeParse(position.results).data ?? position;
  const repoint = (url: unknown) => typeof url === 'string' ? url.replace('searchid=8', 'searchid=9') : url;
  const paging = dictionary.safeParse(original.pages).data;
  const changedResults = { ...original, searchId: '9', sourceURL: repoint(original.sourceURL), nextURL: repoint(original.nextURL),
    pages: { ...paging, links: dictionary.array().parse(paging?.links ?? []).map((link) => ({ ...link, url: repoint(link.url) })) } };
  const wrongQuery = position.results ? { ...position, results: changedResults } : changedResults;
  await run('reject a consistently substituted result ID', 'continue_forum_search', { position: wrongQuery }, [identityCheck()], 'invalid_search_position');
  await run('reject a URL that changes result sort', 'continue_forum_search', { position, url: String(original.nextURL).replace('replies', 'views') },
    [identityCheck()], 'invalid_search_position');
  const strippedCursor = forum.requests.length;
  const rejectedCursor = await client.call('continue_forum_search', { account: 'A', position: original })
    .then((answer) => answer.isError === true, () => true);
  evidence('the filtered cursor cannot be unwrapped into an unsigned legacy position', { rejected: true, requests: [] },
    { rejected: rejectedCursor, requests: forum.requests.slice(strippedCursor) });
  searchFault = 'redirect';
  await run('do not follow a continuation redirect to a different sort', 'continue_forum_search', { position },
    [identityCheck(), searchPage(2)], 'invalid');
  searchFault = 'fulltext';
  await run('reject the forum switching an established full-text mode', 'continue_forum_search', { position },
    [identityCheck(), searchPage(2)], 'invalid_search_position');
  searchFault = 'keyword';
  await run('reject the forum returning another keyword', 'continue_forum_search', { position }, [identityCheck(), searchPage(2)], 'invalid_search_position');
  searchFault = 'page';
  await run('reject the forum returning another page', 'continue_forum_search', { position }, [identityCheck(), searchPage(2)], 'invalid_search_position');
  const activityTool = 'read_forum_member_activity';
  const continueActivity = 'continue_forum_member_activity';
  evidence('member activity tools are read-only', [true, true], [activityTool, continueActivity]
    .map((name) => tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint ?? null));
  const memberPage = (kind: string, page: number, target: string | null, boardId: string | null, actor = 'A') =>
    get('member-activity', { kind, target, boardId, page, representation: 'json' }, actor);
  const activityDetails = (data: Data) => {
    const activity = dictionary.parse(data.activity);
    return { owner: dictionary.parse(activity.owner).id, self: activity.self, scope: activity.scope,
      page: dictionary.parse(activity.pages).current, hidden: activity.hidden,
      rows: dictionary.array().parse(activity.rows).map(({ id, postId }) => ({ id, postId })), continuation: !!data.position };
  };
  const topics = { kind: 'topics', memberId: '303', boardId: '7' };
  const replies = { kind: 'replies', memberId: '303' };
  const drafts = { kind: 'drafts' };
  const expectedActivity = (kind: string, page: string, id: string, postId: string | null, options: {
    owner?: string; boardId?: string; filter?: string; hidden?: number; continuation?: boolean;
  } = {}) => ({ owner: options.owner ?? '303', self: kind === 'draft', scope: { kind,
    filter: options.filter ?? '', boardId: options.boardId ?? null }, page, hidden: options.hidden ?? 0,
    rows: [{ id, postId }], continuation: options.continuation ?? false });
  const firstTopics = await run('read another member’s board-scoped topics', activityTool, { query: topics },
    [identityCheck(), memberPage('thread', 1, '303', '7')], 'ok',
    expectedActivity('thread', '1', '401', null, { boardId: '7', continuation: true }), activityDetails);
  const topicPosition = firstTopics?.position ?? {};
  await run('follow the topic position to the same member and board', continueActivity, { position: topicPosition },
    [identityCheck(), memberPage('thread', 2, '303', '7')], 'ok', expectedActivity('thread', '2', '402', null, { boardId: '7' }), activityDetails);
  const firstReplies = await run('read the member’s visible replies', activityTool, { query: replies },
    [identityCheck(), memberPage('reply', 1, '303', null)], 'ok',
    expectedActivity('reply', '1', '401', '501', { hidden: 1, continuation: true }), activityDetails);
  await run('follow the reply position to a second exact post', continueActivity, { position: firstReplies?.position ?? {} },
    [identityCheck(), memberPage('reply', 2, '303', null)], 'ok',
    expectedActivity('reply', '2', '402', '502', { hidden: 1 }), activityDetails);
  const firstDraft = await run('show only A’s own drafts', activityTool, { query: drafts },
    [identityCheck(), memberPage('draft', 1, null, null)], 'ok',
    expectedActivity('draft', '1', '71', null, { owner: '101', filter: 'save', continuation: true }), activityDetails);
  await run('continue A’s own drafts', continueActivity, { position: firstDraft?.position ?? {} },
    [identityCheck(), memberPage('draft', 2, null, null)], 'ok',
    expectedActivity('draft', '2', '73', null, { owner: '101', filter: 'save' }), activityDetails);
  await run('show only B’s own drafts', activityTool, { account: 'B', query: drafts },
    [identityCheck('B'), memberPage('draft', 1, null, null, 'B')], 'ok',
    expectedActivity('draft', '1', '72', null, { owner: '202', filter: 'save' }), activityDetails);
  await run('reject A’s draft continuation under B', continueActivity, { account: 'B', position: firstDraft?.position ?? {} },
    [identityCheck('B')], 'invalid_member_activity_position');
  const invalidDraftCursor = forum.requests.length;
  const rejectsOtherDrafts = await client.call(activityTool, { account: 'A', query: { ...drafts, memberId: '202' } })
    .then((answer) => answer.isError === true, () => true);
  evidence('cannot request someone else’s drafts', { rejected: true, requests: [] },
    { rejected: rejectsOtherDrafts, requests: forum.requests.slice(invalidDraftCursor) });
  await run('reject the activity position under another approved account', continueActivity, { account: 'B', position: topicPosition },
    [identityCheck('B')], 'invalid_member_activity_position');
  const otherScope = { ...topics, memberId: '606', boardId: '8' };
  const otherURL = String(topicPosition.nextURL).replace('uid=303', 'uid=606').replace('fid=7', 'fid=8');
  await run('reject an edited activity target and board even when the link agrees', continueActivity,
    { position: { ...topicPosition, query: otherScope, nextURL: otherURL } }, [identityCheck()], 'invalid_member_activity_position');
  activityFixture.setFault('page');
  await run('reject the forum serving the wrong member activity page', continueActivity, { position: topicPosition },
    [identityCheck(), memberPage('thread', 2, '303', '7')], 'invalid_member_activity_position');
  activityFixture.setFault('owner');
  await run('reject the forum serving another member’s activity', activityTool, { query: topics },
    [identityCheck(), memberPage('thread', 1, '303', '7')], 'invalid');
  activityFixture.setFault('owner');
  await run('reject the forum serving another member’s drafts', activityTool, { query: drafts },
    [identityCheck(), memberPage('draft', 1, null, null)], 'invalid');
  activityFixture.setFault('viewer');
  await run('reject the forum serving activity to the wrong viewer', activityTool, { query: topics },
    [identityCheck(), memberPage('thread', 1, '303', '7')], 'wrong_account');
} catch {
  setupFailed = true;
} finally {
  if (harness) {
    await harness.close();
    stderrBytes = harness.stderrBytes();
  }
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const counts = {
  requests: forum.requests.length,
  searchSubmissions: forum.requests.filter(({ operation }) => operation === 'search-submit').length,
  loginSubmissions: forum.requests.filter(({ operation }) => operation === 'login-submit').length,
  otherPosts: forum.requests.filter(({ method, operation }) => method === 'POST' && operation !== 'login-submit').length,
  unexpected: forum.requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
};
evidence('only one submission consumes quota', { searchSubmissions: 1, quota: { A: 2, B: 3 } }, { searchSubmissions: counts.searchSubmissions, quota });
evidence('no write or unexpected requests', { otherPosts: 0, unexpected: 0 }, { otherPosts: counts.otherPosts, unexpected: counts.unexpected });
evidence('forum topics, replies and drafts are unchanged', initialListings, activityFixture.state());
const verdict = cases.length > 2 && !setupFailed && stderrBytes === 0 && cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-56.json', `${JSON.stringify({ ticket: 56, identity, counts, cases, setupFailed, stderrBytes, verdict }, null, 2)}\n`, { mode: 0o600 });
console.log(`Ticket #56 replay ${verdict}. Evidence written to artifacts/ticket-56.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
