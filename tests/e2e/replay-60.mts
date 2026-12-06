import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createDebateForum, debateDraft } from './debate-forum.mts';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const archive = process.argv[2] ?? process.env.TSDM_QUALIFICATION_ARCHIVE;
if (!launcher || !archive) throw new Error('Provide the installed launcher and its package archive.');
const installed = dirname(dirname(await realpath(launcher)));
const hash = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const version = async (...path: string[]) => z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(join(installed, ...path, 'package.json'), 'utf8'))).version;
const identity = { archiveSha256: await hash(archive), launcherSha256: await hash(launcher),
  mcpVersion: await version(), sdkVersion: await version('node_modules', 'tsdm-sdk'),
  sdkEntrySha256: await hash(join(installed, 'node_modules/tsdm-sdk/index.js')),
  fixtures: Object.fromEntries(await Promise.all(['replay-60.mts', 'debate-forum.mts', 'forum.mts', 'harness.mts']
    .map(async (name) => [name, await hash(new URL(name, import.meta.url))]))),
};
const fixture = createDebateForum();
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-60-'));
const forum = await startForum(directory, { ...fixture, traceSessions: true });
const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
const harnesses: Harness[] = [];
async function launch(name: string) {
  const harness = await startHarness({ name, pool, directory, effectDir: join(directory, 'effects'),
    approvals: ['A', 'B'], certificate: forum.certificate });
  harnesses.push(harness);
  return harness;
}
const map = z.record(z.string(), z.unknown());
const dataSchema = z.object({ status: z.string(), confirmation: z.string().optional(), terms: map.optional(), selection: map.optional(),
  threadId: z.string().optional(), postId: z.string().optional(), destination: z.string().optional(), cost: z.unknown().optional(),
  debate: map.optional(), nextStep: z.string().optional() });
type Data = z.infer<typeof dataSchema>;
const cases: { id: string; verdict: 'pass' | 'fail'; expected: unknown; observed: unknown;
  requests: unknown; state: ReturnType<typeof fixture.snapshot> }[] = [];
function counters(requests: typeof forum.requests) {
  return {
    publicationPosts: requests.filter(({ operation, method }) => operation === 'publish-debate' && method === 'POST').length,
    effectfulGets: requests.filter(({ operation, method }) => operation === 'vote-debate' && method === 'GET').length,
    otherEffectMethods: requests.filter(({ operation, method }) => (operation === 'vote-debate' && method !== 'GET') ||
      (operation === 'publish-debate' && method !== 'POST')).length,
    replyRequests: requests.filter(({ operation }) => operation === 'debate-reply-route').length,
    unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length,
  };
}
async function run(id: string, expected: unknown, exercise: () => Promise<unknown>, publicationPosts = 0, effectfulGets = 0) {
  const cursor = forum.requests.length;
  let value: unknown = 'scenario_failed';
  try { value = await exercise(); } catch { /* Retain safe trace and case name rather than raw tool output. */ }
  const requests = forum.requests.slice(cursor);
  const expectedEvidence = { result: expected, effects: { publicationPosts, effectfulGets, otherEffectMethods: 0, replyRequests: 0, unexpected: 0 } };
  const observed = { result: value, effects: counters(requests) };
  cases.push({ id, expected: expectedEvidence, observed, requests, state: fixture.snapshot(),
    verdict: isDeepStrictEqual(expectedEvidence, observed) ? 'pass' : 'fail' });
}
async function call(client: Harness, tool: string, input: Record<string, unknown>, options?: Parameters<Harness['call']>[2]): Promise<Data> {
  try { return dataSchema.parse((await client.call(tool, input, options)).structuredContent); }
  catch { return { status: 'invalid_tool_result' }; }
}
const review = (client: Harness, draft = debateDraft) => call(client, 'review_debate_thread', { account: 'A', ...draft });
const publish = (client: Harness, confirmation?: string, draft = debateDraft, account = 'A', confirm = true) =>
  call(client, 'publish_debate_thread', { account, ...draft, confirmation, confirm });
const sideVote = { boardId: '7', threadId: '42', selection: { kind: 'side', stand: 2 } };
const debaterVote = { boardId: '7', threadId: '42', selection: { kind: 'debater', postId: '421' } };
const reviewVote = (client: Harness, input: Record<string, unknown>, account = 'A') =>
  call(client, 'review_debate_vote', { account, ...input });
const vote = (client: Harness, input: Record<string, unknown>, confirmation?: string, account = 'A', confirm = true,
  options?: Parameters<Harness['call']>[2]) => call(client, 'vote_in_debate', { account, ...input, confirmation, confirm }, options);
const inspect = (client: Harness, threadId: string, account = 'A') => call(client, 'inspect_forum_debate', { account, boardId: '7', threadId });
function seenVote(threadId: string) {
  const request = forum.requests.findLast((request) => request.operation === 'vote-debate' && request.threadId === threadId);
  return request && { method: request.method, actor: request.actor, threadId: request.threadId, stand: request.stand ?? null,
    postId: request.postId ?? null, ajax: request.ajax };
}
let setupFailed = false;
try {
  const client = await launch('author');
  let token: string | undefined;
  await run('review both positions and offered settings', { status: 'ready', hasToken: true,
    selection: { affirmative: debateDraft.affirmative, negative: debateDraft.negative, endsAt: debateDraft.endsAt, umpire: debateDraft.umpire, categoryId: null },
    offered: { endsAt: true, umpire: true }, cost: null }, async () => {
    const result = await review(client);
    token = result.confirmation;
    return { status: result.status, hasToken: !!token, selection: result.selection, offered: result.terms?.offered, cost: result.terms?.cost };
  });
  await run('missing authorization dispatches nothing', 'confirmation_required', async () => (await publish(client, token, debateDraft, 'A', false)).status);
  await run('review cannot switch the acting account', 'stale_review', async () => (await publish(client, token, debateDraft, 'B')).status);
  await run('changing one position requires new review', 'stale_review', async () =>
    (await publish(client, token, { ...debateDraft, negative: 'An edited position.' })).status);
  await run('a changed served default requires fresh review', 'changed_terms', async () => {
    const opened = await review(client);
    fixture.setEndDefault('2028-01-19 18:25');
    const result = await publish(client, opened.confirmation);
    fixture.setEndDefault('');
    return result.status;
  });
  await run('an offered publication charge hands off before any write', { status: 'browser-handoff', cost: { amount: 4, currency: 'tsb' } }, async () => {
    fixture.setEditorMode('cost');
    const result = await review(client);
    fixture.setEditorMode('structured');
    return { status: result.status, cost: result.cost };
  });
  await run('publish and verify the opening post and both stored positions', { status: 'created', threadId: '45', postId: '450',
    stored: { tid: 45, affirmative: debateDraft.affirmative, negative: debateDraft.negative, umpire: debateDraft.umpire, endsAt: debateDraft.endsAt } }, async () => {
    const opened = await review(client);
    const result = await publish(client, opened.confirmation);
    return { status: result.status, threadId: result.threadId, postId: result.postId, stored: fixture.snapshot().topics.find(({ tid }) => tid === 45) };
  }, 1);
  await run('the forum’s moderation acknowledgement is distinct', 'moderation', async () => {
    fixture.setOutcome('moderation');
    const opened = await review(client);
    const result = await publish(client, opened.confirmation);
    fixture.setOutcome('success');
    return result.status;
  }, 1);
  await run('mismatched stored positions leave an uncertain publication', 'unknown', async () => {
    fixture.setOutcome('wrong-positions');
    const opened = await review(client);
    const result = await publish(client, opened.confirmation);
    fixture.setOutcome('success');
    return result.status;
  }, 1);
  await run('native publication editor hands off without an effect', 'browser-handoff', async () => {
    fixture.setEditorMode('native');
    const result = await review(client);
    fixture.setEditorMode('structured');
    return result.status;
  });
  let voteToken: string | undefined;
  await run('review the offered negative side with zero effectful GETs', { status: 'ready', hasToken: true,
    selection: { kind: 'side', stand: 2 }, method: 'GET', negative: debateDraft.negative }, async () => {
    const result = await reviewVote(client, sideVote);
    voteToken = result.confirmation;
    return { status: result.status, hasToken: !!voteToken, selection: result.selection, method: result.terms?.method,
      negative: map.parse(result.terms?.positions).negative };
  });
  await run('vote without confirmation dispatches zero GETs', 'confirmation_required', async () =>
    (await vote(client, sideVote, voteToken, 'A', false)).status);
  await run('a vote reviewed under A rejects B', 'stale_review', async () => (await vote(client, sideVote, voteToken, 'B')).status);
  await run('switching side or exact post invalidates confirmation', ['stale_review', 'stale_review'], async () =>
    [(await vote(client, { ...sideVote, selection: { kind: 'side', stand: 1 } }, voteToken)).status,
      (await vote(client, debaterVote, voteToken)).status]);
  await run('a refreshed verified session invalidates prior vote review', 'stale_review', async () => {
    const prior = await reviewVote(client, sideVote);
    const session = forum.requests.findLast(({ operation, actor }) => operation === 'login-submit' && actor === 'A')?.session;
    if (typeof session !== 'string' || !forum.expireSession(session)) return 'fixture_session_missing';
    return (await vote(client, sideVote, prior.confirmation)).status;
  });
  await run('changed served positions invalidate a vote review', 'changed_terms', async () => {
    const prior = await reviewVote(client, sideVote);
    fixture.setNegative(42, 'The forum changed the negative position.');
    const result = await vote(client, sideVote, prior.confirmation);
    fixture.setNegative(42, debateDraft.negative);
    return result.status;
  });
  await run('a disclosed vote fee hands off with no write', { status: 'browser-handoff', cost: { amount: 2, currency: 'tsb' } }, async () => {
    fixture.setVoteCost(true);
    const result = await reviewVote(client, sideVote);
    fixture.setVoteCost(false);
    return { status: result.status, cost: result.cost };
  });
  let consumedVoteToken: string | undefined;
  await run('one exact GET records the confirmed side', { status: 'debate-position-voted', voted: true, negativeVotes: 1,
    request: { method: 'GET', actor: 'A', threadId: '42', stand: 2, postId: null, ajax: true } }, async () => {
    const prior = await reviewVote(client, sideVote);
    const result = await vote(client, sideVote, prior.confirmation);
    consumedVoteToken = prior.confirmation;
    const current = await inspect(client, '42');
    return { status: result.status, voted: current.debate?.viewerVoted, negativeVotes: current.debate?.negativeVotes, request: seenVote('42') };
  }, 0, 1);
  await run('a replayed vote confirmation dispatches zero GETs', 'stale_review', async () => (await vote(client, sideVote, consumedVoteToken)).status);
  await run('the opening post and a self-vote are ineligible', ['refused', 'refused'], async () =>
    [(await reviewVote(client, { ...debaterVote, selection: { kind: 'debater', postId: '420' } })).status,
      (await reviewVote(client, debaterVote)).status]);
  await run('one exact GET votes for another member’s eligible reply', { status: 'debater-voted', offered: { kind: 'debater', postId: '421', stand: 1 },
    request: { method: 'GET', actor: 'B', threadId: '42', stand: null, postId: '421', ajax: true } }, async () => {
    const prior = await reviewVote(client, debaterVote, 'B');
    const result = await vote(client, debaterVote, prior.confirmation, 'B');
    return { status: result.status, offered: prior.selection, request: seenVote('42') };
  }, 0, 1);
  await run('a newly authorized repeat receives an already-voted acknowledgement', 'already-voted', async () => {
    const prior = await reviewVote(client, sideVote);
    return (await vote(client, sideVote, prior.confirmation)).status;
  }, 0, 1);
  await run('different vote variants contend on one debate generation', { first: 'refused', second: 'stale_review', waited: true }, async () => {
    const other = await launch('competitor');
    const firstInput = { ...sideVote, threadId: '43' };
    const otherInput = { ...debaterVote, threadId: '43', selection: { kind: 'debater', postId: '432' } };
    const firstReview = await reviewVote(client, firstInput);
    const otherReview = await reviewVote(other, otherInput);
    const gate = fixture.holdNextVote();
    fixture.setOutcome('refused');
    const first = vote(client, firstInput, firstReview.confirmation);
    try {
      if (!await Promise.race([gate.entered.then(() => true), first.then(() => false)])) return { first: (await first).status };
      const busy = Promise.withResolvers<boolean>();
      const second = vote(other, otherInput, otherReview.confirmation, 'A', true, { timeout: 5000,
        onprogress({ message }) { if (message === 'Waiting for account special-thread coordination') busy.resolve(true); } });
      const waited = await Promise.race([busy.promise, second.then(() => false)]);
      gate.release();
      return { first: (await first).status, second: (await second).status, waited };
    } finally { gate.release(); fixture.setOutcome('success'); }
  }, 0, 1);
  await run('lost vote acknowledgement stays uncertain after exactly one GET', { status: 'unknown', nextStep: 'inspect_forum_debate',
    independentlyObserved: true, retry: 'stale_review', request: { method: 'GET', actor: 'A', threadId: '44', stand: 2, postId: null, ajax: true } }, async () => {
    const input = { ...sideVote, threadId: '44' };
    const prior = await reviewVote(client, input);
    fixture.setOutcome('lost');
    const result = await vote(client, input, prior.confirmation);
    fixture.setOutcome('success');
    const current = await inspect(client, '44');
    const retry = await vote(client, input, prior.confirmation);
    return { status: result.status, nextStep: result.nextStep, independentlyObserved: current.debate?.viewerVoted,
      retry: retry.status, request: seenVote('44') };
  }, 0, 1);
  const openSide = (stand: 1 | 2) => call(client, 'open_debate_side_editor', { account: 'A', boardId: '7', threadId: '42', stand });
  for (const stand of [1, 2] as const) {
    await run(`native editor for side ${stand} makes zero reply requests`, {
      status: 'browser-handoff', path: '/forum.php', sameOrigin: true, hash: '',
      query: { mod: 'post', action: 'reply', fid: '7', tid: '42', stand: String(stand) },
    }, async () => {
      const result = await openSide(stand);
      const destination = result.destination && new URL(result.destination);
      return { status: result.status, ...(destination && { path: destination.pathname, sameOrigin: destination.origin === forum.origin,
        hash: destination.hash, query: Object.fromEntries(destination.searchParams) }) };
    });
  }
  await run('generic native thread is not a side editor', { status: 'side-editor-unavailable', hasDestination: false }, async () => {
    fixture.setJoinMode('native');
    const result = await openSide(2);
    fixture.setJoinMode('normal');
    return { status: result.status, hasDestination: !!result.destination };
  });
  await run('wrong-side editor is rejected without opening it', 'invalid-response', async () => {
    fixture.setJoinMode('wrong-side');
    const result = await openSide(2);
    fixture.setJoinMode('normal');
    return result.status;
  });
  await run('a participant already on the opposite side cannot switch via handoff', 'refused', async () => {
    fixture.setReplyStand(1);
    const result = await openSide(2);
    fixture.setReplyStand(0);
    return result.status;
  });

} catch {
  setupFailed = true;
} finally {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const counts = { requests: forum.requests.length, ...counters(forum.requests) };
const stderrBytes = harnesses.reduce((sum, harness) => sum + harness.stderrBytes(), 0);
const verdict = cases.length > 0 && !setupFailed && stderrBytes === 0 && cases.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-60.json', `${JSON.stringify({ ticket: 60, identity, counts, cases, setupFailed, stderrBytes, verdict }, null, 2)}\n`, { mode: 0o600 });
console.log(`Ticket #60 replay ${verdict}. Evidence written to artifacts/ticket-60.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
