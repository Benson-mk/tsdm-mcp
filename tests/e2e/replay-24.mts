import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import type { Facts, Forum, ForumRequest, Harness, Observation, ReplayCase, ReplayOutcome, TraceEvidence } from './authoring-replay-types.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { arrivedNotice, createNoticeFixture, finalNotice, initialNotices, newerNotice, type FixtureNotice } from './notices-forum.mts';

import type { UnreadNoticePoll } from 'tsdm-sdk';

type UnreadState = ReturnType<ReturnType<typeof createNoticeFixture>['snapshot']>;
type Evidence = TraceEvidence & { before: UnreadState; after: UnreadState; caller: Observation };
type FixtureOutcome = { finalUnread?: UnreadState };
type NoticeScope = Pick<UnreadNoticePoll, 'window' | 'accountCoverage' | 'stop'>;

const reportPath = 'artifacts/ticket-24.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
const fixture = createNoticeFixture();
const outcome: ReplayOutcome & { unsafeCallerResult?: boolean } = {};
const fixtureOutcome: FixtureOutcome = {};
const report = {
  ...outcome,
  ticket: 24,
  candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { ...fixtureOutcome, replaySha256: await hash(import.meta.url), sha256: await hash('./notices-forum.mts'), sharedForumSha256: await hash('./forum.mts'),
    harnessSha256: await hash('./harness.mts'), reset: { accounts: { A: '101', B: '202' }, approvals: { H1: ['A', 'B'] },
      signedInSessions: 0, unread: fixture.snapshot() } },
  cases: [] as ReplayCase<Evidence>[],
};
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-notices-'));
const scan = 'scan_unread_notices';
const mark = 'mark_unread_notices_read';
const request = (operation: string, actor: string, session: string | null = null, facts: Facts = {}): ForumRequest => ({
  operation, method: ['login-submit', 'seen'].includes(operation) ? 'POST' : 'GET', actor, session, ...facts,
});
const status = (actor: string, session: string | null = null) => request('status', actor, session, { identity: actor });
const signIn = (actor: string, session: string) => [status('guest'), request('login-form', 'guest'), request('login-submit', actor, session), status(actor, session)];
const page = (actor: string, session: string, position: Facts, ...ids: string[]) => request('notify', actor, session, { ...position, ids });
const seen = (session: string, effect: string) => request('seen', 'A', session, { noticeOnly: true, matchesFirstPage: true, effect });
const toolResult = (data: Facts, isError = false) => ({ outcome: 'tool-result', isError, data });
const notice = ({ id, dateline, text }: FixtureNotice) => ({ id, dateline, type: 'system', authorId: '0', body: [{ kind: 'text', text }], postDestinations: [] });
const result = (account: 'A' | 'B', rows: FixtureNotice[], forumUnreadCount: number, nextSince: number,
  window: NoticeScope['window'] = 'complete', accountCoverage: NoticeScope['accountCoverage'] = 'exhausted',
  stop: NoticeScope['stop'] = 'exhausted') => ({
  status: 'ok', account, uid: report.fixture.reset.accounts[account], rows: rows.map(notice), window, accountCoverage, stop, forumUnreadCount, nextSince, route: 'regular',
});
const markResult = (status: string, forumUnreadCount: number, nextSince: number, window: NoticeScope['window'] = 'complete',
  accountCoverage: NoticeScope['accountCoverage'] = 'exhausted', stop: NoticeScope['stop'] = 'exhausted') => ({
  status, account: 'A', uid: '101', window, accountCoverage, stop, forumUnreadCount, nextSince,
});
function counts(requests: ForumRequest[]) {
  const count = (operation: string) => requests.filter((entry) => entry.operation === operation).length;
  return { total: requests.length, polls: count('notify'), seen: count('seen'), nativeNoticeOpens: count('native-notices-open'),
    asB: requests.filter(({ actor }) => actor === 'B').length,
    unexpected: count('unexpected') + count('fixture-error') + count('invalid-notice-request') + count('invalid-notice-poll') };
}

let forum: Forum | undefined;
let harness: Harness | undefined;
let privateValues: string[] = [];
async function call(tool: string, input: Facts, expected: Facts, isError = false): Promise<Observation> {
  assert(harness);
  const raw = await harness.call(tool, input);
  if ([...privateValues, ...fixture.privateValues].some((value) => JSON.stringify(raw).includes(value)) ||
      Object.keys(raw).some((key) => !['isError', 'structuredContent', 'content'].includes(key))) {
    report.unsafeCallerResult = true;
    return { outcome: 'unsafe-tool-result' };
  }
  return observeToolResult(raw, expected, isError);
}

async function runCase(id: string, input: Facts | null, orderedRequests: ForumRequest[], before: UnreadState, after: UnreadState,
  caller: Observation, invoke: () => Observation | Promise<Observation>, faultPoint: string | null = null) {
  assert(forum);
  const start = forum.requests.length;
  const observedBefore = fixture.snapshot();
  let observedCaller: Observation;
  try { observedCaller = await invoke(); } catch { observedCaller = { outcome: 'harness-call-failed' }; }
  const observedRequests = forum.requests.slice(start);
  const expected = { orderedRequests, counts: counts(orderedRequests), before, after, caller };
  const observed = { orderedRequests: observedRequests, counts: counts(observedRequests), before: observedBefore,
    after: fixture.snapshot(), caller: observedCaller };
  report.cases.push({ id, input, faultPoint, harness: 'H1', expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return observedCaller;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true });
  privateValues = [forum.origin, directory, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  harness = await startHarness({ name: 'H1', pool, directory, certificate: forum.certificate, approvals: report.fixture.reset.approvals.H1 });
  const initial = { A: ['703', '702', '701'], B: ['801'] };
  const scanInput = { account: 'A', since: 1000 };
  const first = result('A', initialNotices.A.slice(0, 2), 3, 1300);
  await runCase('completed-read-only-window', scanInput, [
    ...signIn('A', 'session-1'), page('A', 'session-1', { since: 1000 }, '703', '702'),
    page('A', 'session-1', { before: '1100_702' }, '701'),
  ], initial, initial, toolResult(first), () => call(scan, scanInput, first));

  const activeA = status('A', 'session-1');
  const startA = (since: number, ...ids: string[]) => page('A', 'session-1', { since }, ...ids);
  const nextA = (before: string, ...ids: string[]) => page('A', 'session-1', { before }, ...ids);
  const deliberate = { account: 'A', confirm: true };
  fixture.limitNextContinuation();
  const partial = { ...result('A', initialNotices.A.slice(0, 2), 3, 1000, 'partial', 'unproven', 'rate-limited'),
    diagnostics: { retryAfter: { kind: 'delay', seconds: 1 } } };
  const partialReceipt = await runCase('rate-limited-continuation-preserves-rows-and-bound', scanInput, [
    activeA, startA(1000, '703', '702'), request('notify', 'A', 'session-1', { before: '1100_702', outcome: 'rate-limited' }),
  ], initial, initial, toolResult(partial), () => call(scan, scanInput, partial), 'page two returns HTTP 429');
  const cooling = { status: 'rate_limited', account: 'A', retryAfterSeconds: 1, dispatch: 'not_dispatched' };
  await runCase('cooldown-blocks-immediate-acknowledgement', deliberate, [], initial, initial, toolResult(cooling, true),
    () => call(mark, deliberate, cooling, true), 'same account is still under Retry-After');

  fixture.arrive('A', arrivedNotice);
  await setTimeout(1150);
  const withArrival = { A: ['704', '703', '702', '701'], B: ['801'] };
  const data = partialReceipt.data;
  const resumeInput = data && typeof data === 'object' && 'nextSince' in data && typeof data.nextSince === 'number'
    ? { account: 'A', since: data.nextSince } : null;
  const resumed = result('A', [arrivedNotice, ...initialNotices.A.slice(0, 2)], 4, 1310);
  await runCase('harness-reuses-its-bound-to-read-current-state', resumeInput ?? null, [
    activeA, startA(1000, '704', '703'), nextA('1200_703', '702', '701'),
  ], withArrival, withArrival, toolResult(resumed), () => resumeInput ? call(scan, resumeInput, resumed) :
    { outcome: 'missing-prior-result' }, 'a notice arrives while the harness waits');

  const noConfirmation = { status: 'confirmation_required', account: 'A' };
  await runCase('mark-requires-deliberate-confirmation', { account: 'A' }, [], withArrival, withArrival,
    toolResult(noConfirmation, true), () => call(mark, { account: 'A' }, noConfirmation, true));
  const bounded = { ...deliberate, maxPages: 1 };
  const incomplete = markResult('not-dispatched', 4, 0, 'partial', 'unproven', 'page-limit');
  await runCase('partial-proof-cannot-mark', bounded, [activeA, startA(0, '704', '703')], withArrival, withArrival,
    toolResult(incomplete, true), () => call(mark, bounded, incomplete, true));

  fixture.setMarkFault('newer');
  const withNewer = { A: [newerNotice.id, ...withArrival.A], B: ['801'] };
  const newer = markResult('newer-unread', 4, 1310);
  await runCase('forum-reports-newer-notices-without-clearing', deliberate, [
    activeA, startA(0, '704', '703'), nextA('1200_703', '702', '701'), activeA, seen('session-1', 'newer-unread'),
  ], withArrival, withNewer, toolResult(newer, true), () => call(mark, deliberate, newer, true),
  'a new notice arrives between the complete poll and the acknowledgement');

  const clearedA = { A: [], B: ['801'] };
  const cleared = markResult('cleared', 5, 1320);
  await runCase('separate-mark-clears-A-including-older-unread', deliberate, [
    activeA, startA(0, '705', '704'), nextA('1305_704', '703', '702'), nextA('1100_702', '701'), activeA, seen('session-1', 'cleared'),
  ], withNewer, clearedA, toolResult(cleared), () => call(mark, deliberate, cleared));
  const readAllA = { account: 'A' };
  const empty = result('A', [], 0, 1320);
  await runCase('independent-readback-finds-A-cleared', readAllA, [activeA, startA(0)], clearedA, clearedA,
    toolResult(empty), () => call(scan, readAllA, empty));
  const readB = { account: 'B' };
  const b = result('B', initialNotices.B, 1, 1320);
  await runCase('independent-readback-finds-B-still-unread', readB, [
    ...signIn('B', 'session-2'), page('B', 'session-2', { since: 0 }, '801'),
  ], clearedA, clearedA, toolResult(b), () => call(scan, readB, b));

  fixture.arrive('A', finalNotice);
  fixture.setMarkFault('lost');
  const unknown = markResult('unknown-effect', 1, 1330);
  await runCase('lost-mark-acknowledgement-is-unknown-without-replay', deliberate, [
    activeA, startA(0, '706'), activeA, seen('session-1', 'cleared-response-lost'),
  ], { A: ['706'], B: ['801'] }, clearedA, toolResult(unknown, true), () => call(mark, deliberate, unknown, true),
  'forum applies the mark then drops its response');
  const current = result('A', [], 0, 1330);
  await runCase('fresh-read-shows-current-state-after-unknown-mark', readAllA, [activeA, startA(0)], clearedA, clearedA,
    toolResult(current), () => call(scan, readAllA, current));
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  report.fixture.finalUnread = fixture.snapshot();
  await harness?.close();
  if (harness?.stderrBytes()) report.unexpectedStderr = true;
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
report.verdict = report.cases.length === 12 && !report.setupFailure && !report.unexpectedStderr && !report.unsafeCallerResult &&
  report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Ticket #24 replay ${report.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
