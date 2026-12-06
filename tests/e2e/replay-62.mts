import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness, type ToolObservation } from './harness.mts';
import { createHistoryForum } from './history-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const archive = process.argv[2];
if (!launcher || !archive) throw new Error('Provide the installed launcher and its package archive.');
const installed = dirname(dirname(await realpath(launcher)));
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const version = async (...path: string[]) => z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(join(installed, ...path, 'package.json'), 'utf8'))).version;
const identity = { archiveSha256: await hash(archive), launcherSha256: await hash(launcher),
  mcpVersion: await version(), sdkVersion: await version('node_modules', 'tsdm-sdk'),
  sdkEntrySha256: await hash(join(installed, 'node_modules/tsdm-sdk/index.js')),
  fixtures: Object.fromEntries(await Promise.all(['replay-62.mts', 'history-forum.mts', 'forum.mts', 'harness.mts']
    .map(async (name) => [name, await hash(new URL(name, import.meta.url))]))),
};
const fixture = createHistoryForum();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-62-'));
const forum = await startForum(directory, fixture);
const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
const cases: object[] = [];
let harness: Harness | undefined;
let failed = false;
const tool = 'read_forum_activity_history';
const base = { boardId: '7', threadId: '42' };
const post = { ...base, postId: '423', threadPage: 3 };
const ratings = { view: 'ratings', ...post };
const credit = { id: '2', title: 'Fictional credits', unit: 'credits' };
const targetRequest = (actor = 'A', page: string | null = '3') => ({ operation: 'history-target', method: 'GET', actor,
  threadId: '42', page, lean: true });
const viewRequest = (view: string, facts: Record<string, unknown> = {}) => ({ operation: 'history-view', method: 'GET', actor: 'A',
  view, threadId: '42', postId: null, memberId: null, page: null, structured: true, ajax: false, ...facts });
const ratingRequest = viewRequest('ratings', { postId: '423' });
const bound = (status: string, target: Record<string, unknown>, account = 'A') => ({ status, account, uid: account === 'A' ? '101' : '202', target });
const ok = (target: Record<string, unknown>, history: object) => ({ ...bound('ok', target), history });
const unavailable = (target: Record<string, unknown>, reason: string, account = 'A') => ({ ...bound('unavailable', target, account), reason });

const toolText = z.tuple([z.strictObject({ type: z.literal('text'), text: z.string() })]);

async function run(id: string, target: Record<string, unknown>, expected: Record<string, unknown>, expectedRequests: object[],
  { account = 'A', mode = 'populated' }: { account?: string; mode?: Parameters<typeof fixture.setMode>[0] } = {}) {
  fixture.setMode(mode);
  const cursor = forum.requests.length;
  let result: ToolObservation | { outcome: 'tool-call-failed' } = { outcome: 'tool-call-failed' };
  try {
    const reply = await harness!.call(tool, { account, target });
    const isError = expected.status !== 'ok';
    const content = toolText.safeParse(reply.content);
    result = (reply.isError ?? false) === isError && isDeepStrictEqual(reply.structuredContent, expected) &&
      content.success && isDeepStrictEqual(JSON.parse(content.data[0].text), expected)
      ? { outcome: 'tool-result', isError, data: expected } : { outcome: 'unexpected-tool-result' };
  } catch { /* Safe mismatch marker. */ }
  const requests = forum.requests.slice(cursor);
  const historyRequests = requests.filter(({ operation }) => operation.startsWith('history-'));
  const otherRequests = requests.filter(({ operation }) => !operation.startsWith('history-') && !['status', 'login-form', 'login-submit'].includes(operation));
  const counts = { reads: historyRequests.filter(({ method }) => method === 'GET').length,
    effectOrUnexpected: historyRequests.filter(({ method }) => method !== 'GET').length + otherRequests.length };
  const pass = result.outcome === 'tool-result' && isDeepStrictEqual(historyRequests, expectedRequests) && counts.effectOrUnexpected === 0;
  if (!pass) failed = true;
  cases.push({ id, verdict: pass ? 'pass' : 'fail', expected, result, expectedRequests, requests, counts, fictionalState: fixture.state() });
}
try {
  harness = await startHarness({ name: 'reader', pool, approvals: ['A', 'B'], certificate: forum.certificate, directory });
  await run('ratings for an exact reply on thread page three', ratings, ok(ratings, { count: 1,
    rows: [{ memberId: '303', name: 'Fictional rater', credit, score: -3, time: 1700000000, reason: 'Fictional rating', digest: false }],
    totals: [{ credit, score: -3 }] }), [targetRequest(), ratingRequest]);
  const moderation = { view: 'moderation', ...base };
  const payments = { view: 'payments', ...base };
  const warnings = { view: 'warnings', ...base, memberId: '303' };
  const comments = { view: 'comments', ...post, page: 2 };
  const views = [
    { target: ratings, proof: targetRequest(), request: ratingRequest, empty: { count: 0, rows: [], totals: [] } },
    { target: moderation, proof: targetRequest('A', null), request: viewRequest('moderation'), empty: { count: 0, reasonsPublic: false, rows: [] },
      history: { count: 1, reasonsPublic: false, rows: [{ operator: { label: 'Fictional staff', kind: 'member', memberId: '303' },
        time: 1700000000, action: 'CLS', description: 'Closed', expiration: 0, active: true, unlimited: true, magic: '' }] } },
    { target: payments, proof: targetRequest('A', null), request: viewRequest('payments'), empty: { count: 0, credit, rows: [] },
      history: { count: 1, credit, rows: [{ memberId: '303', name: 'Fictional payer', time: 1700000000, amount: 5 }] } },
    { target: warnings, proof: targetRequest('A', null), request: viewRequest('warnings', { memberId: '303', structured: false, ajax: true }),
      empty: { rows: [] }, history: { rows: [{ operator: { label: 'Fictional staff' }, time: '2026-01-02', reason: 'Fictional warning' }], summary: '' } },
    { target: comments, proof: targetRequest(), request: viewRequest('comments', { postId: '423', page: '2', ajax: true }),
      empty: { rows: [], page: 2, pages: 1, count: 0, hasNext: false }, history: {
        rows: [{ id: '90', memberId: '303', name: 'Fictional commenter', time: 1700000000, message: 'Fictional comment', canDelete: false }],
        page: 2, pages: 2, count: 2, hasNext: false } },
  ];
  for (const { target, proof, request, empty, history } of views) {
    if (history) await run(`read exact ${target.view}`, target, ok(target, history), [proof, request]);
    await run(`recognized empty ${target.view}`, target, ok(target, empty), [proof, request], { mode: 'empty' });
    await run(`${target.view} restricted for acting account B`, target, unavailable(target, 'refused', 'B'),
      [{ ...proof, actor: 'B' }, { ...request, actor: 'B' }], { account: 'B' });
  }
  await run('unapproved account cannot read a target', ratings, { status: 'account_not_approved' }, [], { account: 'C' });
  const wrongBoard = { ...ratings, boardId: '8' };
  await run('wrong board cannot request the rating history', wrongBoard, unavailable(wrongBoard, 'target_unverified'), [targetRequest()]);
  const wrongPost = { ...ratings, postId: '424' };
  await run('missing post cannot request the rating history', wrongPost, unavailable(wrongPost, 'target_unverified'), [targetRequest()]);
  await run('duplicated post cannot request the rating history', ratings, unavailable(ratings, 'target_unverified'), [targetRequest()], { mode: 'duplicate-post' });
  await run('wrong viewer in the thread proof cannot request the rating history', ratings, unavailable(ratings, 'session_changed'),
    [targetRequest()], { mode: 'wrong-proof-viewer' });
  await run('rating response for a different thread withholds rows', ratings, unavailable(ratings, 'invalid'),
    [targetRequest(), ratingRequest], { mode: 'wrong-target' });
  await run('payment response served to a different viewer withholds rows', payments, unavailable(payments, 'session_changed'),
    [targetRequest('A', null), viewRequest('payments')], { mode: 'wrong-viewer' });
  await run('a different returned comment page withholds rows', comments, unavailable(comments, 'invalid'),
    [targetRequest(), viewRequest('comments', { postId: '423', page: '2', ajax: true })], { mode: 'wrong-page' });
  await run('comment page can be supplied as an authenticated native fragment', comments, ok(comments, {
    rows: [{ memberId: '303', name: 'Fictional commenter', time: '2026-01-02 12:00', message: 'Fictional native comment' }],
    page: 2, pages: 2, hasNext: false }), [targetRequest(), viewRequest('comments', { postId: '423', page: '2', ajax: true })],
  { mode: 'native-comment' });
  await run('unrecognized structured and native ratings are unavailable', ratings, unavailable(ratings, 'incomplete'),
    [targetRequest(), ratingRequest, { ...ratingRequest, structured: false, ajax: true }], { mode: 'unsupported' });

} catch {
  failed = true;
} finally {
  await harness?.close();
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const stderrBytes = harness?.stderrBytes();
const verdict = failed || stderrBytes !== 0 ? 'fail' : 'pass';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-62.json', `${JSON.stringify({ ticket: 62, identity, verdict, stderrBytes, cases }, null, 2)}\n`, { mode: 0o600 });
console.log(`Ticket #62 replay ${verdict}. Evidence written to artifacts/ticket-62.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
