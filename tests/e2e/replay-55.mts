import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { balances, fixtureAccounts, startForum, type ForumRequest } from './forum.mts';
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createDiscoveryViewsFixture, guidePath, guideViews, rankingViews, statisticsOps, statisticsPath } from './discovery-views-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its package archive.');
const installed = dirname(dirname(await realpath(launcher)));
const hash = async (file: string | URL) => createHash('sha256').update(await readFile(file)).digest('hex');
const inputs = ['replay-55.mts', 'discovery-views-forum.mts', 'forum.mts', 'harness.mts'];
const identity = {
  archiveSha256: await hash(archive),
  launcherSha256: await hash(launcher),
  sdk: {
    version: z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(installed, 'node_modules/tsdm-sdk/package.json'), 'utf8'))).version,
    entrySha256: await hash(join(installed, 'node_modules/tsdm-sdk/index.js')),
  },
  fixtures: Object.fromEntries(await Promise.all(inputs.map(async (file) => [file, await hash(new URL(file, import.meta.url))]))),
};
const viewTool = 'read_forum_discovery';
const continuationTool = 'continue_forum_guide';
const response = z.object({ status: z.string(), account: z.string(), uid: z.string(), view: z.record(z.string(), z.unknown()).optional(),
  position: z.record(z.string(), z.unknown()).optional() });
const record = z.record(z.string(), z.unknown());
const rows = record.array();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-55-'));
const fixture = createDiscoveryViewsFixture();
const before = structuredClone(fixture.reset());
const forum = await startForum(directory, fixture);
const cases: { id: string; expected: unknown; observed: unknown; verdict: 'pass' | 'fail' }[] = [];
const statuses = (actor = 'A'): ForumRequest[] => [{ operation: 'status', method: 'GET', actor, identity: actor }];
const login = (actor: string): ForumRequest[] => [
  ...statuses('guest'), { operation: 'login-form', method: 'GET', actor: 'guest' },
  { operation: 'login-submit', method: 'POST', actor }, ...statuses(actor),
];
const get = (operation: string, facts: Record<string, unknown> = {}): ForumRequest => ({ operation, method: 'GET', actor: 'A', ...facts });
const guide = (view: string, facts: Record<string, unknown> = {}) =>
  get('guide', { view, boardId: null, filter: '', searchKey: '', page: 1, kind: '', representation: 'json', ...facts });
const stats = (op: string, boardId: string | null = null, month: string | null = null) => get('statistics', { op, boardId, month });
const chart = get('trend-chart', { op: 'trend', type: 'all' });
function evidence(id: string, expected: unknown, observed: unknown) {
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}
const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
let setupFailed = false;
let stderrBytes = 0;
try {
  harness = await startHarness({ name: 'H1', pool, approvals: ['A', 'B'], directory, certificate: forum.certificate });
  const client = harness;
  const { tools } = await client.listTools();
  evidence('registered discovery tool is read-only', true, tools.find((tool) => tool.name === viewTool)?.annotations?.readOnlyHint ?? null);

  evidence('registered continuation tool is read-only', true, tools.find((tool) => tool.name === continuationTool)?.annotations?.readOnlyHint ?? null);

  type Data = z.infer<typeof response>;
  type Project = (view: Record<string, unknown>, data: Data) => unknown;
  async function run(id: string, args: Record<string, unknown>, requests: ForumRequest[], status: string, details?: unknown,
    project?: Project, name = viewTool) {
    const cursor = forum.requests.length;
    const account = args.account ?? 'A';
    const uid = account === 'A' ? '101' : '202';
    let outcome: unknown = { status: 'call_failed' };
    let data: Data | undefined;
    try {
      const answer = await client.call(name, { account, ...args });
      const parsed = response.safeParse(answer.structuredContent);
      if (parsed.success) {
        data = parsed.data;
        outcome = { status: data.status, account: data.account, uid: data.uid, isError: answer.isError ?? false,
          ...(project && { details: project(record.parse(data.view), data) }),
          ...(status !== 'ok' && { hasData: data.view !== undefined || data.position !== undefined }) };
      } else outcome = { status: 'missing_structured_result' };
    } catch { /* do not record unvalidated results or raw transport errors */ }
    evidence(id, { outcome: { status, account, uid, isError: status !== 'ok', ...(project && { details }),
      ...(status !== 'ok' && { hasData: false }) }, requests }, { outcome, requests: forum.requests.slice(cursor) });
    return data;
  }
  await run('forum homepage', { view: 'homepage' }, [...login('A'), get('homepage', { section: null, representation: 'json' })], 'ok',
    { kind: 'homepage', groups: ['Astronomy', 'Other'], favorites: ['7'] }, (view) => {
      const home = record.parse(view.homepage);
      return { kind: view.kind, groups: rows.parse(home.groups).map(({ title }) => title),
        favorites: rows.parse(home.favoriteBoards).map(({ id }) => id) };
    });
  await run('homepage section', { view: 'homepage', url: '/forum.php?gid=5' }, [...statuses(), get('homepage', { section: '5', representation: 'json' })],
    'ok', { groups: ['5'] }, (view) => ({ groups: rows.parse(record.parse(view.homepage).groups).map(({ sourceId }) => sourceId) }));
  for (const view of guideViews) {
    await run(`guide ${view}`, { view: 'guide', url: guidePath(view) }, [...statuses(), guide(view, { kind: view === 'my' ? 'thread' : '' })],
      'ok', { view, ids: view === 'index' ? [] : ['42'], modules: view === 'index' ? ['hot'] : [] },
      (data) => ({ view: data.view, ids: rows.parse(data.rows).map(({ id }) => id), modules: rows.parse(data.modules).map((module) => module.view) }));
  }
  await run('my guide replies', { view: 'guide', url: `${guidePath('my')}&type=reply` }, [...statuses(), guide('my', { kind: 'reply' })],
    'ok', ['501'], (data) => rows.parse(data.rows).map(({ postId }) => postId));
  const tags = await run('tag cloud', { view: 'tags' }, [...statuses(), get('tags', { id: null, type: null, page: '1' })], 'ok',
    [{ id: '4', count: 12, label: 'Astronomy' }], (data) => rows.parse(data.tags).map(({ id, count, label }) => ({ id, count, label })));
  const tagPreview = await run('follow the tag preview', { view: 'tags', url: rows.safeParse(tags?.view?.tags).data?.[0]?.url },
    [...statuses(), get('tags', { id: '4', type: null, page: '1' })], 'ok', { tag: '4', ids: ['42'] },
    (data) => ({ tag: data.tagId, ids: rows.parse(data.rows).map(({ id }) => id) }));
  const tagTopics = await run('follow the full tag listing', { view: 'tags', url: tagPreview?.view?.moreURL },
    [...statuses(), get('tags', { id: '4', type: 'thread', page: '1' })], 'ok', { tag: '4', ids: ['42'] },
    (data) => ({ tag: data.tagId, ids: rows.parse(data.rows).map(({ id }) => id) }));
  await run('follow the next tag page', { view: 'tags', url: tagTopics?.view?.nextURL },
    [...statuses(), get('tags', { id: '4', type: 'thread', page: '2' })], 'ok', { tag: '4', ids: ['43'], page: '2' },
    (data) => ({ tag: data.tagId, ids: rows.parse(data.rows).map(({ id }) => id), page: record.parse(data.pages).current }));
  for (const [type, views] of Object.entries(rankingViews)) {
    for (const view of views) {
      await run(`rankings ${type} ${view}`, { view: 'rankings', url: `/misc.php?mod=ranklist&type=${type}&view=${view}` },
        [...statuses(), get('rankings', { type, view })], 'ok', { scope: { type, view }, rows: [{ id: type === 'member' ? '303' : '42', rank: 1, value: '12' }] },
        (data) => ({ scope: data.scope, rows: rows.parse(data.rows).map(({ id, rank, value }) => ({ id, rank, value })) }));
    }
  }
  for (const op of statisticsOps) {
    await run(`statistics ${op}`, { view: 'statistics', url: statisticsPath(op) }, [...statuses(), stats(op)],
      'ok', { op, title: 'Forum statistics', cell: '12' }, (data) => {
        const table = rows.parse(data.tables)[0];
        return { op: data.operation, title: data.title, cell: rows.array().parse(table.rows)[1][1].text };
      });
  }
  const boardStats = `${statisticsPath('forumstat')}&fid=7&month=2026-11`;
  await run('board monthly statistics and daily trend', { view: 'statistics', url: boardStats }, [...statuses(), stats('forumstat', '7', '2026-11')],
    'ok', { url: boardStats, labels: ['2026-11-01'], values: [12] }, (data) => ({ url: z.string().parse(data.sourceURL).replace(forum.origin, ''),
      labels: record.parse(data.dailyTrend).labels, values: rows.parse(record.parse(data.dailyTrend).series)[0].values }));
  await run('forum trend follows offered XML', { view: 'trend' }, [...statuses(), stats('trend'), chart],
    'ok', { labels: ['11-01'], series: [{ id: '0', title: 'Posts', values: [12] }] }, ({ labels, series }) => ({ labels, series }));
  await run('no trend means no XML', { view: 'trend', url: statisticsPath('basic') }, [...statuses(), stats('basic')], 'trend_unavailable');
  fixture.setFault('bad-chart');
  await run('incomplete chart', { view: 'trend' }, [...statuses(), stats('trend'), chart], 'incomplete');
  await run('foreign guide is never fetched', { view: 'guide', url: 'https://other.invalid/forum.php?mod=guide&view=new' }, statuses(), 'invalid');
  await run('different route is never fetched', { view: 'tags', url: guidePath('new') }, statuses(), 'invalid');
  for (const [searchKey, status] of [['redirect', 'invalid'], ['restricted', 'permission']]) {
    await run(`guide ${searchKey}`, { view: 'guide', url: `${guidePath('new')}&searchkey=${searchKey}` },
      [...statuses(), guide('new', { searchKey })], status);
  }
  fixture.setFault('wrong-query');
  await run('forum returns another guide query', { view: 'guide', url: guidePath('new') }, [...statuses(), guide('new')], 'invalid');
  const guideFacts = { boardId: '7', filter: 'typeid', searchKey: 'planets' };
  const firstURL = `${guidePath('new')}&fid=7&filter=typeid&searchkey=planets`;
  const first = await run('start scoped guide', { view: 'guide', url: firstURL }, [...statuses(), guide('new', guideFacts)], 'ok',
    { page: '1', scope: { kind: '', boardId: '7', filter: 'typeid', searchKey: 'planets' }, id: '42', hasPosition: true },
    (view, data) => ({ page: record.parse(view.pages).current, scope: view.scope, id: rows.parse(view.rows)[0].id,
      hasPosition: typeof data.position?.proof === 'string' }));
  const position = first?.position ?? {};
  const changedURL = (key: string) => String(position[key] ?? '').replace('planets', 'comets');
  await run('continuation rejects another approved account', { account: 'B', position }, login('B'),
    'invalid_guide_position', undefined, undefined, continuationTool);
  await run('continuation rejects an altered next query', { position: { ...position, nextURL: changedURL('nextURL') } }, statuses(),
    'invalid_guide_position', undefined, undefined, continuationTool);
  await run('continuation rejects editing both URL queries together', { position: { ...position,
    sourceURL: changedURL('sourceURL'), nextURL: changedURL('nextURL') } }, statuses(),
    'invalid_guide_position', undefined, undefined, continuationTool);
  const nextGuide = guide('new', { ...guideFacts, page: 2 });
  await run('continue to returned page using the originating query', { position }, [...statuses(), nextGuide], 'ok',
    { page: '2', id: '43', next: null, hasPosition: false }, (view, data) => ({ page: record.parse(view.pages).current,
      id: rows.parse(view.rows)[0].id, next: view.nextURL, hasPosition: data.position !== undefined }), continuationTool);
  fixture.setFault('wrong-page');
  await run('continuation refuses a different returned page', { position }, [...statuses(), nextGuide],
    'invalid_guide_position', undefined, undefined, continuationTool);
  for (const account of fixtureAccounts) {
    const cursor = forum.requests.length;
    const { uid, spendableTsb: amount } = balances[account];
    const expected = { status: 'ok', account, uid, amount, creditType: 'tsb', creditName: '天使币' };
    const result = await client.call('read_spendable_balance', { account });
    evidence(`spendable credits unchanged for ${account}`, {
      result: { outcome: 'tool-result', isError: false, data: expected },
      requests: [...statuses(account), ...statuses(account), { operation: 'balance', actor: account, method: 'GET' }],
    }, { result: observeToolResult(result, expected), requests: forum.requests.slice(cursor) });
  }
  fixture.setFault('wrong-viewer');
  await run('forum returns another viewer', { view: 'guide', url: guidePath('new') }, [...statuses(), guide('new')], 'wrong_account');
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
const after = fixture.state();
const counts = {
  requests: forum.requests.length,
  identityChecks: forum.requests.filter(({ operation }) => operation === 'status').length,
  loginSubmissions: forum.requests.filter(({ operation }) => operation === 'login-submit').length,
  otherPosts: forum.requests.filter(({ method, operation }) => method === 'POST' && operation !== 'login-submit').length,
  unexpected: forum.requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
};
evidence('forum content remains unchanged', before, after);
evidence('no write or unexpected requests', { otherPosts: 0, unexpected: 0 }, { otherPosts: counts.otherPosts, unexpected: counts.unexpected });
const verdict = cases.length > 2 && !setupFailed && stderrBytes === 0 && cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-55.json', `${JSON.stringify({ ticket: 55, identity, counts, cases, setupFailed, stderrBytes, verdict }, null, 2)}\n`, { mode: 0o600 });
console.log(`Ticket #55 replay ${verdict}. Evidence written to artifacts/ticket-55.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
