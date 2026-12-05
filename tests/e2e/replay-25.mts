import assert from 'node:assert/strict';
import { containsPrivateValue, failedEvidence, injectReportCanary, probePrivateReport, writeReplayEvidence } from './replay-evidence.mts';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startForum } from './forum.mts';
import type { Facts, Forum, ForumRequest, Harness, Observation, ReplayCase, ReplayOutcome, TraceEvidence } from './authoring-replay-types.mts';
import sdk from '../../node_modules/tsdm-sdk/package.json' with { type: 'json' };
import lock from '../../package-lock.json' with { type: 'json' };
import { observeToolResult, startHarness, writePrivateJson } from './harness.mts';
import { createMessageFixture, type Conversation, type StoredMessage } from './messages-forum.mts';

type MessageState = ReturnType<ReturnType<typeof createMessageFixture>['snapshot']>;
type Evidence = TraceEvidence & { before: MessageState; after: MessageState; caller: Observation };
type CapturedReport = Facts & { ticket: 25; verdict: 'pass' | 'fail'; cases: unknown[] };

const faultMode = process.argv.includes('--privacy-fault');
const faultPath = 'artifacts/ticket-25-privacy-fault.json';
const reportPath = faultMode ? faultPath : 'artifacts/ticket-25.json';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const hash = async (file: string) => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex');
// Run the fault cases under a parent that can inspect stdout and stderr privately.
const childMode = process.argv.includes('--capture-child');
if (!childMode) {
  const privacyMarker = `Fictional PM ${createHash('sha256').update(crypto.randomUUID()).digest('hex')}`;
  await rm(reportPath, { force: true });
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--capture-child'], {
    encoding: 'utf8', env: { ...process.env, TSDM_TEST_PRIVATE_MARKER: privacyMarker },
  });
  let report: CapturedReport | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(reportPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && 'ticket' in parsed && parsed.ticket === 25 &&
        'verdict' in parsed && (parsed.verdict === 'pass' || parsed.verdict === 'fail') &&
        'cases' in parsed && Array.isArray(parsed.cases)) {
      report = { ...parsed, ticket: parsed.ticket, verdict: parsed.verdict, cases: parsed.cases };
    }
  } catch { /* No readable evidence. */ }
  const expectedSummary = `Ticket #25 replay ${report?.verdict}. Evidence written to ${reportPath}.\n`;
  const failureOutputSafe = !child.stdout?.includes(privacyMarker) && !child.stderr?.includes(privacyMarker) &&
    child.stdout === expectedSummary && child.stderr === '';
  const probe = await probePrivateReport(fileURLToPath(import.meta.url), faultPath, 25);
  if (report) {
    report.cases.push(probe);
    report.failureOutputSafe = failureOutputSafe;
    if (!failureOutputSafe || child.status !== 0 || probe.verdict !== 'pass') report.verdict = 'fail';
  }
  const saved = await writeReplayEvidence(reportPath, report ?? failedEvidence(25, 'missing_or_invalid_child_evidence'));
  console.log(`Ticket #25 replay ${saved.verdict}. Evidence written to ${reportPath}.`);
  process.exit(saved.verdict === 'pass' ? 0 : 1);
}
const fixture = createMessageFixture(process.env.TSDM_TEST_PRIVATE_MARKER);
const outcome: ReplayOutcome & { privacyVerified?: boolean } = {};
const fixtureOutcome: { expectedConfigFilesOnly?: boolean } = {};
const report = {
  ...outcome, ticket: 25, candidate: { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) },
  sdk: { version: sdk.version, integrity: lock.packages['node_modules/tsdm-sdk'].integrity },
  fixture: { ...fixtureOutcome, replaySha256: await hash(import.meta.url), sha256: await hash('./messages-forum.mts'), sharedForumSha256: await hash('./forum.mts'),
    harnessSha256: await hash('./harness.mts'), reset: { accounts: { A: '101', B: '202' }, approvals: { H1: ['A', 'B'] },
      signedInSessions: 0, state: fixture.snapshot() } }, cases: [] as ReplayCase<Evidence>[] };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-messages-'));
const list = 'list_private_conversations';
const open = 'open_private_conversation';
const send = 'send_private_message';
const req = (operation: string, actor: string, session: string | null = null, facts: Facts = {}): ForumRequest => ({ operation,
  method: ['login-submit', 'pm-send'].includes(operation) ? 'POST' : 'GET', actor, session, ...facts });
const status = (actor: string, session: string | null = null) => req('status', actor, session, { identity: actor });
const signIn = (actor: string, session: string) => [status('guest'), req('login-form', 'guest'), req('login-submit', actor, session), status(actor, session)];
const state = (unreadA: string[], stored: StoredMessage[] = []): MessageState => ({ unread: { A: unreadA, B: ['301'] }, stored });
const roster = (actor: 'A' | 'B', threads: Record<string, Conversation>) => ({ status: 'ok', account: actor, uid: report.fixture.reset.accounts[actor], closed: false, omittedGroups: 0,
  conversations: Object.entries(threads).map(([peerId, thread]) => {
    const latest = thread.messages[thread.messages.length - 1];
    return { id: thread.id, peerId, peerName: `Fictional peer ${peerId}`,
      preview: latest.text, unread: thread.unread, timestamp: latest.time };
  }) });
const conversation = (thread: Conversation, peerId = '301') => ({ status: 'ok', account: 'A', uid: '101', peerId, effect: 'may-mark-read',
  peerName: `Fictional peer ${peerId}`, page: 1, pages: 1, hasNext: false, count: thread.messages.length,
  messages: thread.messages.map(({ id, senderId, text, time }) => ({ id, senderId, sender: senderId === '101' ? 'Fictional account A' : `Fictional peer ${senderId}`,
    time, body: [{ kind: 'text', text }] })) });
type PublicMessageResult = Facts & {
  conversations?: ReturnType<typeof roster>['conversations'];
  messages?: ReturnType<typeof conversation>['messages'];
};

function safe(data: PublicMessageResult): Facts {
  const { conversations, messages, ...summary } = data;
  if (conversations) summary.conversations = conversations.map(({ id, peerId, unread }) => ({ id, peerId, unread, previewMatched: true }));
  if (messages) summary.messages = messages.map(({ id, senderId }) => ({ id, senderId, bodyMatched: true }));
  return summary;
}
const receipt = (data: PublicMessageResult, isError = false) => ({ outcome: 'tool-result', isError, data: safe(data) });
const counts = (requests: ForumRequest[]) => ({ total: requests.length, sends: requests.filter(({ operation }) => operation === 'pm-send').length,
  opens: requests.filter(({ operation }) => operation === 'pm-open').length,
  nativeLists: requests.filter(({ operation }) => operation === 'native-pm-list').length,
  asB: requests.filter(({ actor }) => actor === 'B').length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length });
let forum: Forum | undefined;
let harness: Harness | undefined;
let pool: string;
let initialFiles: string[] | undefined;
const privateValues = [directory];
const launch = async (name: string) => {
  assert(forum);
  harness = await startHarness({ name, pool, directory, certificate: forum.certificate, approvals: ['A', 'B'] });
};
const close = async () => {
  if (!harness) return;
  await harness.close();
  if (harness.stderrBytes()) report.unexpectedStderr = true;
  harness = undefined;
};
const call = (tool: string, input: Facts, expected: PublicMessageResult, isError = false) => async (): Promise<Observation> => {
  assert(harness);
  const result = await harness.call(tool, input);
  if (Object.keys(result).some((key) => !['content', 'structuredContent', 'isError'].includes(key))) return { outcome: 'unexpected-tool-result' };
  const observation = observeToolResult(result, expected, isError);
  return observation.outcome === 'tool-result' ? receipt(expected, isError) : observation;
};
async function check(id: string, input: Facts, trace: ForumRequest[], before: MessageState, after: MessageState,
  caller: Observation, run: () => Promise<Observation>, faultPoint: string | null = null) {
  assert(forum);
  const start = forum.requests.length;
  const actualBefore = fixture.snapshot();
  let value: Observation;
  try { value = await run(); } catch { value = { outcome: 'harness-call-failed' }; }
  const orderedRequests = forum.requests.slice(start);
  const expected = { orderedRequests: trace, counts: counts(trace), before, after, caller };
  const observed = { orderedRequests, counts: counts(orderedRequests), before: actualBefore, after: fixture.snapshot(), caller: value };
  report.cases.push({ id, harness: 'H1', input, faultPoint, expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return value;
}

try {
  forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true });
  privateValues.push(forum.origin, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password]));
  pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  initialFiles = (await readdir(directory)).sort();
  await launch('H1');
  const listA = { account: 'A' };
  const openA = { account: 'A', peerId: '301' };
  const deliberate = { ...openA, confirm: true };
  const a1 = status('A', 'session-1');
  const initial = state(['301', '302']);
  const openedState = state(['302']);
  const firstList = roster('A', fixture.threads.A);
  await check('list-A-conversations-without-marking', listA, [...signIn('A', 'session-1'), req('pm-list', 'A', 'session-1')],
    initial, initial, receipt(firstList), call(list, listA, firstList));
  const confirmation = { status: 'confirmation_required', ...openA };
  await check('opening-requires-separate-confirmation', openA, [], initial, initial, receipt(confirmation, true), call(open, openA, confirmation, true));
  const first = conversation(fixture.threads.A['301']);
  await check('open-marks-only-the-selected-conversation-read', deliberate, [a1, req('pm-open', 'A', 'session-1', { peer: '301', markedRead: true })],
    initial, openedState, receipt(first), call(open, deliberate, first));
  const afterOpen = roster('A', fixture.threads.A);
  await check('list-observes-the-read-state-change', listA, [a1, req('pm-list', 'A', 'session-1')],
    openedState, openedState, receipt(afterOpen), call(list, listA, afterOpen));

  const skipped = { status: 'not_submitted', ...openA, reason: 'confirmation_required' };
  await check('unconfirmed-send-makes-zero-requests', openA, [], openedState, openedState, receipt(skipped, true),
    call(send, { ...openA, message: fixture.drafts.accepted }, skipped, true));
  fixture.refuseNextDialog();
  const refused = { status: 'not_submitted', account: 'A', uid: '101', peerId: '302', reason: 'refused' };
  const sendToOther = { account: 'A', peerId: '302', confirm: true };
  await check('refused-form-proves-no-send', sendToOther, [a1, req('pm-dialog', 'A', 'session-1', { peer: '302', outcome: 'refused' })],
    openedState, openedState, receipt(refused, true), call(send, { ...sendToOther, message: fixture.drafts.accepted }, refused, true));

  const ack = { status: 'accepted', account: 'A', uid: '101', peerId: '301', messageId: '2001' };
  const posted: StoredMessage = { actor: 'A', peer: '301', id: '2001' };
  const acceptedState = state(['302'], [posted]);
  const saved = await check('one-send-returns-matching-acknowledgement', deliberate, [a1,
    req('pm-dialog', 'A', 'session-1', { peer: '301', markedRead: false }),
    req('pm-send', 'A', 'session-1', { peer: '301', draftMatches: true, outcome: 'acknowledged', id: '2001' }),
  ], openedState, acceptedState, receipt(ack), call(send, { ...deliberate, message: fixture.drafts.accepted }, ack));

  fixture.loseNextResponse();
  const unknown = { status: 'unknown', account: 'A', uid: '101', peerId: '301' };
  const landed = state(['302'], [posted, { actor: 'A', peer: '301', id: '2002' }]);
  await check('lost-response-leaves-send-unknown', deliberate, [a1,
    req('pm-dialog', 'A', 'session-1', { peer: '301', markedRead: false }),
    req('pm-send', 'A', 'session-1', { peer: '301', draftMatches: true, outcome: 'stored-response-lost', id: '2002' }),
  ], acceptedState, landed, receipt(unknown, true), call(send, { ...deliberate, message: fixture.drafts.lost }, unknown, true),
  'forum stores the draft and drops the acknowledgement');
  await check('restart-with-no-automatic-replay', {}, [], landed, landed, { outcome: 'connected', callerRetainedReceipt: true }, async () => {
    await close();
    await launch('H1-restart');
    const data = saved.data;
    return { outcome: 'connected', callerRetainedReceipt: Boolean(data && typeof data === 'object' &&
      'messageId' in data && data.messageId === '2001') };
  });
  const current = conversation(fixture.threads.A['301']);
  await check('current-conversation-is-separate-from-send-receipt', deliberate, [
    ...signIn('A', 'session-2'), req('pm-open', 'A', 'session-2', { peer: '301', markedRead: false }),
  ], landed, landed, receipt(current), call(open, deliberate, current));
  const bInput = { account: 'B' };
  const bList = roster('B', fixture.threads.B);
  await check('B-conversation-remains-unread', bInput, [...signIn('B', 'session-3'), req('pm-list', 'B', 'session-3')],
    landed, landed, receipt(bList), call(list, bInput, bList));
} catch {
  report.setupFailure = 'fictional replay failed outside a tool call';
} finally {
  await close();
  await forum?.close();
  const expectedFiles = initialFiles && [...initialFiles, 'H1.json', 'H1-restart.json'].sort();
  report.fixture.expectedConfigFilesOnly = Boolean(expectedFiles && isDeepStrictEqual((await readdir(directory)).sort(), expectedFiles));
  await rm(directory, { recursive: true, force: true });
}
if (faultMode) injectReportCanary(report, fixture.privateValues);
const secrets = [...privateValues, ...fixture.privateValues];
report.privacyVerified = !containsPrivateValue(JSON.stringify(report), secrets);
report.verdict = report.cases.length === 11 && !report.setupFailure && !report.unexpectedStderr && report.privacyVerified &&
  report.fixture.expectedConfigFilesOnly && report.cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const saved = await writeReplayEvidence(reportPath, report, secrets);
console.log(`Ticket #25 replay ${saved.verdict}. Evidence written to ${reportPath}.`);
process.exitCode = saved.verdict === 'pass' ? 0 : 1;
