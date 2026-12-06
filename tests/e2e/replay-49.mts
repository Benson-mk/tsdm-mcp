import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { startForum, type ForumRequest } from './forum.mts';
import { startHarness, writePrivateJson } from './harness.mts';
import { createProfileForum } from './profile-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
if (!launcher) throw new Error('Set TSDM_QUALIFICATION_LAUNCHER to the installed tsdm-mcp binary.');
const sha256 = async (file: string | URL) => createHash('sha256').update(await readFile(file)).digest('hex');
const installed = new URL('../', pathToFileURL(await realpath(launcher)));
const mcpPackage = JSON.parse(await readFile(new URL('package.json', installed), 'utf8'));
const sdkPackage = JSON.parse(await readFile(new URL('node_modules/tsdm-sdk/package.json', installed), 'utf8'));
const archive = process.env.TSDM_QUALIFICATION_ARCHIVE;
const candidate = { mcpVersion: mcpPackage.version, sdkVersion: sdkPackage.version, launcherSha256: await sha256(launcher),
  ...(archive && { archive: { filename: basename(archive), sha256: await sha256(archive) } }) };
const files = ['replay-49.mts', 'profile-forum.mts', 'forum.mts', 'harness.mts'];
const fixtureFiles = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await sha256(new URL(file, import.meta.url))])));
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-member-profile-'));
const fixture = createProfileForum();
const cases: { id: string; expected: unknown; observed: unknown; verdict: string }[] = [];
let setupFailed = false;
let unexpectedStderr = false;
let forum: Awaited<ReturnType<typeof startForum>> | undefined;
let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
const get = (operation: string, actor: string, facts?: Record<string, unknown>): ForumRequest => ({ method: 'GET', operation, actor, ...facts });
const status = (actor: string, identity = actor) => get('status', actor, { identity });
const signIn = (actor: string) => [status('guest'), get('login-form', 'guest'),
  { method: 'POST' as const, operation: 'login-submit', actor }, status(actor)];
const profileRead = (actor: string, requested: string, route = 'structured') => get('member-read', actor, { requested, route });
const viewer = { account: 'A', uid: '101' };
const owner = { uid: '204', username: 'Fictional Birch' };
const viewerB = { account: 'B', uid: '202' };
const activity = { onlineHours: 10, registeredAt: 1700000000, lastVisitedAt: null, lastActiveAt: null, lastPostedAt: null, timezone: null };
const structuredProfile = (origin: string, uid = '204') => ({
  avatarURL: null, online: false, emailVerified: null, videoVerified: null, customTitle: 'Cloud watcher', signature: [], secondaryTitleURL: null,
  fields: [{ id: 'bio', title: 'About', text: 'Observes clouds', content: [{ kind: 'text', text: 'Observes clouds' }] }],
  medals: [{ id: '90', name: 'Helper', imageURL: null, description: 'Thanks' }], managedForums: [],
  groups: { admin: null, member: { id: '7', title: 'Member', iconURL: null } }, activity, timeOffsetHours: null, checkin: null,
  stats: { friends: 3, friendsURL: `${origin}/home.php?mod=space&uid=${uid}&do=friend&view=me&from=space`, points: 79,
    credits: [{ id: '2', title: '天使币', text: '5 枚', value: 5, unit: '枚' }] },
});
const nativeProfile = { ...structuredProfile('https://fictional-forum.invalid'), customTitle: null, fields: [], medals: [],
  groups: { admin: null, member: null }, activity: { ...activity, registeredAt: null },
  stats: { friends: null, friendsURL: null, points: null, credits: [] } };
const wrongAccount = { status: 'wrong_account', account: 'A', nextStep: 'check_private_sign_in_setup',
  guidance: 'Configure TSDM_SIGN_IN_DIR as an absolute owner-only directory and restart this harness. Run recover_sign_in explicitly before starting new work.' };

async function runCase(id: string, tool: string, args: Record<string, unknown>, requests: ForumRequest[],
  expectedResult: Record<string, unknown>, privateAddress?: string) {
  if (!forum || !harness) throw new Error('Replay requires a connected harness.');
  const start = forum.requests.length;
  const isError = expectedResult.status !== 'ok';
  const safeResult = JSON.parse(JSON.stringify(expectedResult).replaceAll(forum.origin, 'https://fictional-forum.invalid'));
  const expected = { requests, count: requests.length, result: { outcome: 'tool-result', isError, data: safeResult } };
  let result: unknown;
  try {
    const received = await harness.call(tool, args);
    const wireExpected = privateAddress ? { ...expectedResult, registrationIP: { status: 'visible', address: privateAddress } } : expectedResult;
    const content = received.content;
    const text = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
    const matches = text?.type === 'text' && typeof text.text === 'string' &&
      isDeepStrictEqual({ ...received, isError: received.isError ?? false, content: [{ ...text, text: JSON.parse(text.text) }] },
        { isError, content: [{ type: 'text', text: wireExpected }], structuredContent: wireExpected });
    result = matches ? expected.result : { outcome: 'unexpected-tool-result' };
  } catch {
    result = { outcome: 'harness-call-failed' };
  }
  const observedRequests = forum.requests.slice(start);
  const observed = { requests: observedRequests, count: observedRequests.length, result };
  cases.push({ id, expected, observed, verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' });
}

try {
  forum = await startForum(directory, fixture);
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  harness = await startHarness({ name: 'profile', pool, approvals: ['A', 'B'], certificate: forum.certificate, directory });
  const lookup = (id: string, args: Record<string, unknown>, requests: ForumRequest[], expected: Record<string, unknown>) =>
    runCase(id, 'lookup_forum_member', args, requests, expected);
  await lookup('unapproved-account', { account: 'C', uid: '204' }, [], { status: 'account_not_approved' });
  await lookup('no-selected-account', { uid: '204' }, [], { status: 'account_required' });
  await lookup('two-selectors', { account: 'A', uid: '204', username: 'Fictional Birch' }, [], { status: 'invalid_target' });
  await lookup('invalid-uid', { account: 'A', uid: '0204' }, [], { status: 'invalid_target' });
  await lookup('exact-name', { account: 'A', username: 'fictional birch' },
    [...signIn('A'), profileRead('A', 'fictional birch')], { status: 'ok', viewer, owner });
  await lookup('exact-uid', { account: 'A', uid: 205 }, [status('A'), profileRead('A', '205')],
    { status: 'ok', viewer, owner: { uid: '205', username: 'Fictional Birchwood' } });
  await lookup('similar-name-is-not-exact', { account: 'A', username: 'Fictional Bir' },
    [status('A'), profileRead('A', 'Fictional Bir')], { status: 'identity_unverified', viewer });
  await lookup('missing-uid', { account: 'A', uid: '999' },
    [status('A'), profileRead('A', '999')], { status: 'missing', viewer });
  await lookup('missing-name', { account: 'A', username: 'Fictional Missing' },
    [status('A'), profileRead('A', 'Fictional Missing')], { status: 'missing', viewer });
  const read = (id: string, args: Record<string, unknown>, requests: ForumRequest[], expected: Record<string, unknown>, privateAddress?: string) =>
    runCase(id, 'read_forum_member_profile', args, requests, expected, privateAddress);
  const input = { account: 'A', uid: '204' };
  const explicit = { ...input, includeRegistrationIP: true };
  const profile = { status: 'ok', viewer, owner, representation: 'structured', profile: structuredProfile(forum.origin) };
  const visible = { registrationIP: { status: 'visible' } };
  await read('visible-profile-default-omits-ip', input, [status('A'), profileRead('A', '204')], profile);
  await read('explicit-ip-from-verified-structured-profile', explicit, [status('A'), profileRead('A', '204')],
    { ...profile, ...visible }, fixture.registrationIP);
  await read('other-approved-account-has-no-visible-ip', { ...explicit, account: 'B' }, [...signIn('B'), profileRead('B', '204')],
    { ...profile, viewer: viewerB, registrationIP: { status: 'unavailable' } });
  await read('hidden-profile', { ...explicit, uid: '208' }, [status('A'), profileRead('A', '208')], { status: 'hidden', viewer });
  await read('missing-profile', { ...explicit, uid: '999' }, [status('A'), profileRead('A', '999')], { status: 'missing', viewer });
  await read('unavailable-profile', { ...explicit, uid: '209' }, [status('A'), profileRead('A', '209'), profileRead('A', '209', 'native')],
    { status: 'unavailable', viewer });
  const native = { status: 'ok', viewer, owner: { uid: '210', username: 'Fictional Maple' }, representation: 'native', profile: nativeProfile };
  await read('explicit-ip-from-verified-native-profile', { ...explicit, uid: '210' },
    [status('A'), profileRead('A', '210'), profileRead('A', '210', 'native')], { ...native, ...visible }, fixture.nativeRegistrationIP);
  await read('explicitly-withheld-registration-ip', { ...explicit, uid: '211' },
    [status('A'), profileRead('A', '211'), profileRead('A', '211', 'native')],
    { ...native, owner: { ...native.owner, uid: '211' }, registrationIP: { status: 'hidden' } });
  await read('arbitrary-text-is-not-an-ip', { ...explicit, uid: '213' }, [status('A'), profileRead('A', '213')],
    { ...profile, owner: { ...owner, uid: '213' }, profile: structuredProfile(forum.origin, '213'), registrationIP: { status: 'unavailable' } });
  for (const [id, uid] of [['wrong-owner', '207'], ['unknown-viewer', '212'], ['guest-viewer', '214']] as const) {
    await read(id, { ...explicit, uid }, [status('A'), profileRead('A', uid)], { status: 'identity_unverified', viewer });
  }
  await read('wrong-profile-viewer', { ...explicit, uid: '206' }, [status('A'), profileRead('A', '206')], wrongAccount);
  await harness.close();
  unexpectedStderr = harness.stderrBytes() !== 0;
  harness = await startHarness({ name: 'fresh-profile', pool, approvals: ['A'], certificate: forum.certificate, directory });
  await read('configured-but-unapproved-account', { ...explicit, account: 'B' }, [], { status: 'account_not_approved' });
  forum.setIdentityFault('B');
  await read('wrong-sign-in-stops-before-profile', explicit, [...signIn('A').slice(0, -1), status('A', 'B')],
    { ...wrongAccount, dispatch: 'not_dispatched' });
} catch {
  setupFailed = true;
} finally {
  if (harness) {
    await harness.close();
    unexpectedStderr ||= harness.stderrBytes() !== 0;
  }
  await forum?.close();
  await rm(directory, { recursive: true, force: true });
}
const requests = forum?.requests ?? [];
const forumState = {
  loginSubmissions: requests.filter(({ operation }) => operation === 'login-submit').length,
  signedInProfileReads: requests.filter(({ operation, actor }) => operation === 'member-read' && actor === 'A').length,
  otherApprovedProfileReads: requests.filter(({ operation, actor }) => operation === 'member-read' && actor === 'B').length,
  guestProfileReads: requests.filter(({ operation, actor }) => operation === 'member-read' && actor === 'guest').length,
  profileWrites: requests.filter(({ method, operation }) => method !== 'GET' && operation !== 'login-submit').length,
  unexpectedRequests: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
};
const verdict = cases.length === 24 && cases.every(({ verdict }) => verdict === 'pass') &&
  !setupFailed && !unexpectedStderr && !forumState.guestProfileReads && !forumState.profileWrites && !forumState.unexpectedRequests ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
const report = JSON.stringify({ ticket: 49, candidate, fixtureFiles, setupFailed, unexpectedStderr, forumState, cases, verdict }, null, 2);
const privateValues = [fixture.registrationIP, fixture.nativeRegistrationIP, fixture.lastVisitIP, fixture.privateMarker,
  ...Object.values(forum?.accounts ?? {}).flatMap(({ identifier, password }) => [identifier, password])];
if (privateValues.some((value) => report.includes(value))) throw new Error('Replay report contains a private value.');
await writeFile('artifacts/ticket-49.json', report + '\n');
console.log(`Ticket #49 replay ${verdict}. Evidence written to artifacts/ticket-49.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
