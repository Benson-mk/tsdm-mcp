import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { startForum, type ForumRequest } from './forum.mts';
import { startHarness, writePrivateJson } from './harness.mts';
import { createOnlineMembersForum, type OnlineScenario } from './online-members-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const archive = process.env.TSDM_QUALIFICATION_ARCHIVE;
if (!launcher || !archive) throw new Error('Set TSDM_QUALIFICATION_LAUNCHER and TSDM_QUALIFICATION_ARCHIVE for the installed candidate.');
const installed = new URL('../', pathToFileURL(await realpath(launcher)));
const mcpPackage = JSON.parse(await readFile(new URL('package.json', installed), 'utf8'));
const sdkPackage = JSON.parse(await readFile(new URL('node_modules/tsdm-sdk/package.json', installed), 'utf8'));
const sha256 = async (file: string | URL) => createHash('sha256').update(await readFile(file)).digest('hex');
const candidate = { mcpVersion: mcpPackage.version, sdkVersion: sdkPackage.version, launcherSha256: await sha256(launcher),
  archive: { filename: basename(archive), sha256: await sha256(archive) } };
const fixtureFiles = Object.fromEntries(await Promise.all(['replay-51.mts', 'online-members-forum.mts', 'forum.mts', 'harness.mts']
  .map(async (file) => [file, await sha256(new URL(file, import.meta.url))])));
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-online-members-'));
const fixture = createOnlineMembersForum();
const cases: { id: string; expected: unknown; observed: unknown; verdict: string }[] = [];
let setupFailed = false;
let unexpectedStderr = false;
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
const get = (operation: string, actor: string, facts?: Record<string, unknown>): ForumRequest => ({ method: 'GET', operation, actor, ...facts });
const status = (actor = 'A', viewer = '101') => get('status', actor, { viewer });
const capability = (actor = 'A', viewer = '101') => get('online-capability', actor, { viewer });
const list = (scope: string, pageSent: string | null = null, viewer = '101', actor = 'A', uidsSent: string | null = null) =>
  get('online-list', actor, { scope, pageSent, uidsSent, viewer });
const signIn = (actor = 'A', uid = '101') => [get('status', 'guest', { identity: 'guest' }), get('login-form', 'guest'),
  { method: 'POST' as const, operation: 'login-submit', actor }, status(actor, uid)];
const viewer = { account: 'A', uid: '101' };
const unknownCounts = { members: null, guests: null, invisible: null };
const birch = { id: '204', name: 'Fictional Birch', groupId: '10', groupTitle: 'Member', lastActivity: 1794534100, invisible: false };
const elm = { id: '206', name: 'Fictional Elm', groupId: null, groupTitle: null, lastActivity: null, invisible: null };
const ok = { status: 'ok', viewer, seeInvisible: null, counts: unknownCounts };
const pageView = { ...ok, scope: 'members', perPage: 1, total: 2 };

async function runCase(id: string, args: Record<string, unknown> | undefined, requests: ForumRequest[], data: Record<string, unknown>,
  scenario?: OnlineScenario): Promise<Record<string, unknown> | undefined> {
  if (!forum || !harness) throw new Error('Replay requires a connected harness.');
  fixture.reset(scenario);
  const start = forum.requests.length;
  const isError = data.status !== 'ok';
  const expected = { requests, count: requests.length, result: { outcome: 'tool-result', isError, data } };
  let matched: Record<string, unknown> | undefined;
  let result: unknown = { outcome: 'missing-continuation' };
  try {
    if (args) {
      const received = await harness.call('read_online_members', args);
      const content = received.content;
      const text = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
      const matches = text?.type === 'text' && typeof text.text === 'string' &&
        isDeepStrictEqual({ ...received, isError: received.isError ?? false, content: [{ ...text, text: JSON.parse(text.text) }] },
          { isError, content: [{ type: 'text', text: data }], structuredContent: data });
      const structured = received.structuredContent;
      if (matches && structured && typeof structured === 'object' && 'nextPage' in structured) {
        matched = { nextPage: structured.nextPage };
      }
      result = matches ? expected.result : { outcome: 'unexpected-tool-result' };
    }
  } catch {
    result = { outcome: 'harness-call-failed' };
  }
  const observedRequests = forum.requests.slice(start);
  const observed = { requests: observedRequests, count: observedRequests.length, result };
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
  return matched;
}

try {
  forum = await startForum(directory, fixture);
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  harness = await startHarness({ name: 'online-members', pool, approvals: ['A', 'B'], certificate: forum.certificate, directory });
  const first = await runCase('default-members-page', { account: 'A' }, [...signIn(), capability(), list('members')],
    { ...pageView, page: 1, nextPage: 2, members: [birch] });
  await runCase('follow-returned-next-page', typeof first?.nextPage === 'number' ? { account: 'A', scope: 'members', page: first.nextPage } : undefined,
    [status(), capability(), list('members', '2')], { ...pageView, page: 2, nextPage: null, members: [elm] });
  await runCase('wrong-capability-viewer-stops-before-list', { account: 'A' }, [status(), capability('A', '202')],
    { status: 'session-changed', viewer, phase: 'capability' }, 'wrong-capability-viewer');
  await runCase('wrong-list-viewer-yields-no-data', { account: 'A' }, [status(), capability(), list('members', null, '202')],
    { status: 'session-changed', viewer, phase: 'list' }, 'wrong-list-viewer');
  await runCase('wrong-page-yields-no-continuation', { account: 'A', page: 2 }, [status(), capability(), list('members', '2')],
    { status: 'invalid-response', viewer, phase: 'list' }, 'wrong-page');
  await runCase('wrong-scope-yields-no-presence', { account: 'A' }, [status(), capability(), list('members')],
    { status: 'invalid-response', viewer, phase: 'list' }, 'wrong-scope');
  await runCase('guest-list-cannot-supply-presence', { account: 'A' }, [status(), capability(), list('members', null, '0')],
    { status: 'login', viewer, phase: 'list' }, 'guest-list-viewer');
  await runCase('unavailable-capability-stops-before-list', { account: 'A' }, [status(), capability()],
    { status: 'unavailable', viewer, phase: 'capability' }, 'unavailable');
  await runCase('ordinary-counts-preserve-withheld-and-zero', { account: 'A' }, [status(), capability(), list('members')],
    { ...pageView, page: 1, nextPage: 2, seeInvisible: false, counts: { ...unknownCounts, guests: 0 }, members: [birch] }, 'ordinary-counts');
  for (const scenario of ['unauthorized-invisible', 'unestablished-invisible'] as const) {
    await runCase(scenario, { account: 'A' }, [status(), capability(), list('members')],
      { status: 'incomplete', viewer, phase: 'list' }, scenario);
  }
  const viewerB = { account: 'B', uid: '202' };
  const ash = { id: '205', name: 'Fictional Ash', groupId: null, groupTitle: null, lastActivity: null, invisible: true };
  await runCase('privileged-online-friends', { account: 'B', scope: 'friends' },
    [...signIn('B', '202'), capability('B', '202'), list('friends', null, '202', 'B')],
    { ...ok, viewer: viewerB, scope: 'friends', seeInvisible: true, counts: { members: 8, guests: 3, invisible: 2 }, members: [ash] });
  await runCase('privileged-empty-page-preserves-measured-zero', { account: 'B' },
    [status('B', '202'), capability('B', '202'), list('members', null, '202', 'B')],
    { ...pageView, viewer: viewerB, page: 1, nextPage: null, total: 0, seeInvisible: true, counts: { members: 0, guests: 0, invisible: 0 }, members: [] },
    'privileged-empty');
  const selected = { ...ok, scope: 'uids', members: [birch] };
  const hugeUid = '9007199254740993';
  const selection = ['204', '205', hugeUid];
  await runCase('selected-omissions-remain-unknown', { account: 'A', scope: 'uids', uids: selection },
    [status(), capability(), list('uids', null, '101', 'A', selection.join(','))], { ...selected, unknownUids: ['205', hugeUid] });
  const maximum = ['204', ...Array.from({ length: 99 }, (_, index) => String(1000 + index))];
  await runCase('selection-accepts-exactly-100', { account: 'A', scope: 'uids', uids: maximum },
    [status(), capability(), list('uids', null, '101', 'A', maximum.join(','))], { ...selected, unknownUids: maximum.slice(1) });
  await runCase('unrequested-row-invalidates-selection', { account: 'A', scope: 'uids', uids: ['204'] },
    [status(), capability(), list('uids', null, '101', 'A', '204')], { status: 'invalid-response', viewer, phase: 'list' }, 'unrequested-member');
  for (const [id, args] of [
    ['zero-page', { page: 0 }], ['fractional-page', { page: 1.5 }], ['friends-with-page', { scope: 'friends', page: 1 }],
    ['selection-with-page', { scope: 'uids', page: 1, uids: ['204'] }], ['members-with-uids', { uids: ['204'] }],
    ['friends-with-uids', { scope: 'friends', uids: ['204'] }], ['selection-without-uids', { scope: 'uids' }],
    ['empty-selection', { scope: 'uids', uids: [] }], ['oversized-selection', { scope: 'uids', uids: [...maximum, '1100'] }],
    ['malformed-selection', { scope: 'uids', uids: ['204', '0205'] }], ['zero-uid', { scope: 'uids', uids: ['0'] }],
  ] as const) {
    await runCase(id, { account: 'A', ...args }, [], { status: 'invalid-input', phase: 'input' });
  }
  await runCase('account-required', {}, [], { status: 'account_required' });
  await runCase('account-not-approved', { account: 'C' }, [], { status: 'account_not_approved' });
  await runCase('wrong-sign-in-stops-before-capability', { account: 'A' }, [status('A', '202')],
    { status: 'wrong_account', account: 'A', nextStep: 'check_private_sign_in_setup', dispatch: 'not_dispatched',
      guidance: 'Configure TSDM_SIGN_IN_DIR as an absolute owner-only directory and restart this harness. Run recover_sign_in explicitly before starting new work.' },
    'wrong-verified-viewer');
} catch {
  setupFailed = true;
} finally {
  if (harness) {
    await harness.close();
    unexpectedStderr = harness.stderrBytes() !== 0;
  }
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
const requests = forum?.requests ?? [];
const forumState = {
  approvals: ['A', 'B'], loginSubmissions: requests.filter(({ operation }) => operation === 'login-submit').length,
  onlineLists: requests.filter(({ operation }) => operation === 'online-list').length,
  guestLists: requests.filter(({ operation, actor }) => operation === 'online-list' && actor === 'guest').length,
  otherWrites: requests.filter(({ method, operation }) => method !== 'GET' && operation !== 'login-submit').length,
  unexpectedRequests: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
};
const verdict = cases.length === 30 && cases.every(({ verdict }) => verdict === 'pass') &&
  !setupFailed && !unexpectedStderr && !forumState.guestLists && !forumState.otherWrites && !forumState.unexpectedRequests ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const report = JSON.stringify({ ticket: 51, candidate, fixtureFiles, setupFailed, unexpectedStderr, forumState, cases, verdict }, null, 2);
const privateValues = Object.values(forum?.accounts ?? {}).flatMap(({ identifier, password }) => [identifier, password]);
if (privateValues.some((value) => report.includes(value))) throw new Error('Replay report contains a private value.');
await writeFile('artifacts/ticket-51.json', report + '\n');
console.log(`Ticket #51 replay ${verdict}. Evidence written to artifacts/ticket-51.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
