import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createBountyForum } from './bounty-forum.mts';
import { startForum } from './forum.mts';
import { observeCreditContention, startHarness, writePrivateJson, type Harness } from './harness.mts';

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
  fixtures: Object.fromEntries(await Promise.all(['replay-58.mts', 'bounty-forum.mts', 'forum.mts', 'harness.mts']
    .map(async (name) => [name, await hash(new URL(name, import.meta.url))]))),
};
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-58-'));
const fixture = createBountyForum();
const forum = await startForum(directory, { ...fixture, traceSessions: true });
const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
const harnesses: Harness[] = [];
async function launch(name: string, effectDir = 'effects') {
  const harness = await startHarness({ name, pool, directory, effectDir: join(directory, effectDir),
    approvals: ['A', 'B'], certificate: forum.certificate });
  harnesses.push(harness);
  return harness;
}
const dataSchema = z.object({ status: z.string(), reviewToken: z.string().optional(), terms: z.unknown().optional(),
  post: z.object({ threadId: z.string(), postId: z.string() }).optional(), bestPostId: z.string().nullable().optional() });
type Data = z.infer<typeof dataSchema>;
const cases: { id: string; verdict: 'pass' | 'fail'; expected: unknown; observed: unknown;
  requests: unknown; state: ReturnType<typeof fixture.snapshot> }[] = [];
const publish = { operation: 'publish', boardId: '7', reward: 11, subject: 'Fictional bounty', message: 'Find the object in this fictional sky.' };
const termProjection = { reward: 11, credit: { id: 2, title: '天使币', unit: '' }, minimum: 1, maximum: 50,
  available: 80, taxRate: 0.2, taxCharge: 3, total: 14, expirationDays: 30 };
const review = (client: Harness, choices: Record<string, unknown> = publish, account = 'A') =>
  call(client, 'review_forum_bounty', { account, choices });
const confirm = (client: Harness, reviewToken: string | undefined, choices: Record<string, unknown> = publish, account = 'A', confirmed = true, options?: Parameters<Harness['call']>[2]) =>
  call(client, 'confirm_forum_bounty', { account, choices, reviewToken: reviewToken ?? 'unavailable', confirmed }, options);
async function call(client: Harness, tool: string, input: Record<string, unknown>, options?: Parameters<Harness['call']>[2]) {
  try { return dataSchema.parse((await client.call(tool, input, options)).structuredContent); }
  catch { return { status: 'invalid_tool_result' } satisfies Data; }
}
const award = { operation: 'award', boardId: '7', threadId: '42', postId: '421' };
const inspect = (client: Harness, threadId: string) => call(client, 'inspect_forum_bounty', { account: 'A', boardId: '7', threadId });
const isEffect = ({ operation }: { operation: string }) => ['publish-bounty', 'award-bounty'].includes(operation);
async function scenario(id: string, expected: unknown, run: () => Promise<unknown>) {
  const cursor = forum.requests.length;
  let observed: unknown = 'scenario_failed';
  let verdict: 'pass' | 'fail' = 'fail';
  try {
    const result = await run();
    observed = { result, effects: forum.requests.slice(cursor).filter(isEffect).length };
    assert.deepEqual(observed, expected);
    verdict = 'pass';
  } catch { /* Evidence contains selected result fields and a redacted forum trace. */ }
  cases.push({ id, verdict, expected, observed, requests: forum.requests.slice(cursor), state: fixture.snapshot() });
}
let setupFailed = false;
try {
  const client = await launch('author');
  let token: string | undefined;
  await scenario('review served reward, rounded tax, denomination and limits', { result: { status: 'review', terms: termProjection, hasToken: true }, effects: 0 }, async () => {
    const result = await review(client);
    token = result.reviewToken;
    return { status: result.status, terms: result.terms, hasToken: Boolean(token) };
  });
  await scenario('missing confirmation dispatches nothing', { result: 'confirmation_required', effects: 0 }, async () =>
    (await confirm(client, token, publish, 'A', false)).status);
  await scenario('approval binds the acting account', { result: 'stale_review', effects: 0 }, async () =>
    (await confirm(client, token, publish, 'B')).status);
  await scenario('changed reward is stale', { result: 'stale_review', effects: 0 }, async () =>
    (await confirm(client, token, { ...publish, reward: 12 })).status);
  await scenario('changed opening message is stale', { result: 'stale_review', effects: 0 }, async () =>
    (await confirm(client, token, { ...publish, message: 'A different fictional message.' })).status);
  await scenario('a served zero maximum stays open-ended', { result: { status: 'review', maximum: null }, effects: 0 }, async () => {
    fixture.setMaximum(0);
    const result = await review(client);
    fixture.setMaximum(50);
    return { status: result.status, maximum: z.object({ maximum: z.number().nullable() }).parse(result.terms).maximum };
  });
  await scenario('tax-only change requires fresh review', { result: 'stale_review', effects: 0 }, async () => {
    fixture.setTax(0.3);
    const result = await confirm(client, token);
    fixture.setTax(0.2);
    return result.status;
  });
  await scenario('the earlier review stays stale after the old tax returns', { result: 'stale_review', effects: 0 }, async () =>
    (await confirm(client, token)).status);
  await scenario('missing denomination hands off without an effect', { result: 'browser_handoff', effects: 0 }, async () => {
    fixture.setEditorMode('no-credit');
    const result = await review(client);
    fixture.setEditorMode('structured');
    return result.status;
  });
  await scenario('the reward outside the served limits is refused', { result: 'reward_unavailable', effects: 0 }, async () =>
    (await review(client, { ...publish, reward: 51 })).status);
  await scenario('publish and verify the opening and exact reward', { result: { status: 'published', post: { threadId: '43', postId: '430' }, balance: 66, price: 11 }, effects: 1 }, async () => {
    const fresh = await review(client);
    const result = await confirm(client, fresh.reviewToken);
    const snapshot = fixture.snapshot();
    return { status: result.status, post: result.post, balance: snapshot.balance, price: snapshot.threads.find(({ id }) => id === 43)?.price };
  });
  await scenario('a renewed session invalidates a prior review', { result: 'stale_review', effects: 0 }, async () => {
    const prior = await review(client);
    const session = forum.requests.findLast(({ operation, actor }) => operation === 'login-submit' && actor === 'A')?.session;
    if (typeof session !== 'string' || !forum.expireSession(session)) return 'fixture_session_missing';
    return (await confirm(client, prior.reviewToken)).status;
  });
  await scenario('the native editor hands off without an effect', { result: 'browser_handoff', effects: 0 }, async () => {
    fixture.setEditorMode('native');
    const result = await review(client);
    fixture.setEditorMode('structured');
    return result.status;
  });
  await scenario('tax-inclusive total must fit the disclosed balance', { result: 'reward_unavailable', effects: 0 }, async () => {
    fixture.setTax(0.9);
    const result = await review(client, { ...publish, reward: 40 });
    fixture.setTax(0.2);
    return result.status;
  });
  await scenario('explicit moderation is distinct from a published receipt', { result: 'moderation', effects: 1 }, async () => {
    fixture.setOutcome('moderation');
    const prior = await review(client);
    const result = await confirm(client, prior.reviewToken);
    fixture.setOutcome('success');
    return result.status;
  });
  await scenario('competing reviewed publications dispatch once even on refusal', {
    result: { first: 'refused', second: 'stale_review', waitedForCreditLock: true, balance: 66 }, effects: 1,
  }, async () => {
    const other = await launch('competing');
    const firstReview = await review(client);
    const secondReview = await review(other);
    fixture.setOutcome('refused');
    const gate = fixture.holdNextPublication();
    const first = confirm(client, firstReview.reviewToken);
    try {
      const reachedEffect = await Promise.race([gate.entered.then(() => true), first.then(() => false)]);
      if (!reachedEffect) return { first: (await first).status };
      const contention = observeCreditContention();
      const second = confirm(other, secondReview.reviewToken, publish, 'A', true, contention.options);
      const waitedForCreditLock = await contention.before(second);
      gate.release();
      return { first: (await first).status, second: (await second).status, waitedForCreditLock, balance: fixture.snapshot().balance };
    } finally { gate.release(); fixture.setOutcome('success'); }
  });
  await scenario('the opening post and an unoffered reply are ineligible', { result: ['refused', 'refused'], effects: 0 }, async () => {
    return [(await review(client, { ...award, postId: '420' })).status, (await review(client, { ...award, postId: '422' })).status];
  });
  await scenario('a GET offered for bounty award cannot dispatch', { result: 'invalid_response', effects: 0 }, async () => {
    fixture.setAwardMethod('GET');
    const result = await review(client, award);
    fixture.setAwardMethod('POST');
    return result.status;
  });
  let awardToken: string | undefined;
  await scenario('review the exact eligible reply and its reward', { result: { status: 'review', reward: 11, hasToken: true }, effects: 0 }, async () => {
    const result = await review(client, award);
    awardToken = result.reviewToken;
    return { status: result.status, reward: z.object({ reward: z.number() }).parse(result.terms).reward, hasToken: !!awardToken };
  });
  await scenario('a changed award reply requires fresh review', { result: 'stale_review', effects: 0 }, async () =>
    (await confirm(client, awardToken, { ...award, postId: '422' })).status);
  await scenario('the forum identifies the awarded exact reply', { result: { status: 'awarded', bestPostId: '421', independent: '421' }, effects: 1 }, async () => {
    const result = await confirm(client, awardToken, award);
    return { status: result.status, bestPostId: result.bestPostId, independent: (await inspect(client, '42')).bestPostId };
  });
  await scenario('an affirmative award receipt is separate from unavailable readback', {
    result: { status: 'acknowledged', independentlyVerified: '411', reconciliation: 'prior_award_verified' }, effects: 1,
  }, async () => {
    const choice = { ...award, threadId: '41', postId: '411' };
    const prior = await review(client, choice);
    fixture.hideNextAwardRead();
    const result = await confirm(client, prior.reviewToken, choice);
    const independentlyVerified = (await inspect(client, '41')).bestPostId;
    const reconciliation = (await confirm(client, prior.reviewToken, choice)).status;
    return { status: result.status, independentlyVerified, reconciliation };
  });
  const secondAward = { ...award, threadId: '43', postId: '431' };
  await scenario('explicit award refusal leaves the bounty open', { result: { status: 'refused', independent: null }, effects: 1 }, async () => {
    fixture.setOutcome('refused');
    const prior = await review(client, secondAward);
    const result = await confirm(client, prior.reviewToken, secondAward);
    fixture.setOutcome('success');
    return { status: result.status, independent: (await inspect(client, '43')).bestPostId };
  });
  await scenario('a lost award receipt permits an independent read and reconciliation', {
    result: { status: 'unknown', independent: '431', reconciliation: 'prior_award_verified' }, effects: 1,
  }, async () => {
    fixture.setOutcome('lost');
    const prior = await review(client, secondAward);
    const result = await confirm(client, prior.reviewToken, secondAward);
    fixture.setOutcome('success');
    const independent = await inspect(client, '43');
    const reconciled = await confirm(client, prior.reviewToken, secondAward);
    return { status: result.status, independent: independent.bestPostId, reconciliation: reconciled.status };
  });
  await scenario('a lost publication is never repeated and its exact thread can be inspected', {
    result: { status: 'unknown', independent: 'ok', retry: 'unknown', balance: 52 }, effects: 1,
  }, async () => {
    fixture.setOutcome('lost');
    const prior = await review(client);
    const result = await confirm(client, prior.reviewToken);
    fixture.setOutcome('success');
    const independent = await inspect(client, '44');
    const retry = await confirm(client, prior.reviewToken);
    return { status: result.status, independent: independent.status, retry: retry.status, balance: fixture.snapshot().balance };
  });
  await scenario('a mismatched published reward leaves the receipt uncertain', {
    result: { status: 'unknown', independent: 'ok', actualReward: 12 }, effects: 1,
  }, async () => {
    const independentHarness = await launch('mismatched-readback', 'readback-effects');
    fixture.setReadbackPriceDelta(1);
    const prior = await review(independentHarness);
    const result = await confirm(independentHarness, prior.reviewToken);
    fixture.setReadbackPriceDelta(0);
    const independent = await inspect(independentHarness, '45');
    return { status: result.status, independent: independent.status, actualReward: fixture.snapshot().threads.at(-1)?.price };
  });
} catch {
  setupFailed = true;
} finally {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const stderrBytes = harnesses.reduce((sum, harness) => sum + harness.stderrBytes(), 0);
const counts = { requests: forum.requests.length, effects: forum.requests.filter(isEffect).length,
  publicationPosts: forum.requests.filter(({ operation, method }) => operation === 'publish-bounty' && method === 'POST').length,
  awardPosts: forum.requests.filter(({ operation, method }) => operation === 'award-bounty' && method === 'POST').length,
  effectfulGets: forum.requests.filter((request) => isEffect(request) && request.method === 'GET').length,
  unexpected: forum.requests.filter(({ operation }) => ['unexpected', 'fixture-error'].includes(operation)).length };
const verdict = cases.length > 0 && !setupFailed && stderrBytes === 0 && counts.unexpected === 0 && counts.effectfulGets === 0 &&
  cases.every((entry) => entry.verdict === 'pass') ? 'pass' : 'fail';
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/ticket-58.json', `${JSON.stringify({ ticket: 58, identity, counts, cases, setupFailed, stderrBytes, verdict }, null, 2)}\n`, { mode: 0o600 });
console.log(`Ticket #58 replay ${verdict}. Evidence written to artifacts/ticket-58.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
