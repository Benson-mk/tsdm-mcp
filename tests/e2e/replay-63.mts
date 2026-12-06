import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { createFeedbackForum, optionLabel, postTarget, threadTarget as target } from './feedback-forum.mts';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { containsPrivateValue, writeReplayEvidence } from './replay-evidence.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the packed archive and installed launcher.');
const sha256 = async (path: string | URL) => createHash('sha256').update(await readFile(path)).digest('hex');
const identity = { archiveSha256: await sha256(archive), launcherSha256: await sha256(launcher),
  sources: Object.fromEntries(await Promise.all(['replay-63.mts', 'feedback-forum.mts', 'forum.mts', 'harness.mts', 'replay-evidence.mts']
    .map(async name => [name, await sha256(new URL(name, import.meta.url))]))) };
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-feedback-'));
const fixture = createFeedbackForum();
const { effects } = fixture;
let replaceOn: 'status' | 'form' | undefined;
const forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true,
  statusFields: { thread_lists: ['ratings'] }, beforeRoute(route) {
    const action = route.url.searchParams.get('action');
    const replace = route.actor === 'A' && (replaceOn === 'status' && action === 'status' || replaceOn === 'form' &&
      route.url.pathname === '/misc.php' && route.url.searchParams.get('mod') === 'report' && route.request.method === 'GET');
    if (replace) {
      replaceOn = undefined;
      route.expireSession();
      route.issueSession('A');
      route.record('same-uid-session-replaced');
    }
    return false;
  } });
const privateValues = [...fixture.fixtureSecrets, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
const cases: { id: string; expected: string; observed: string; effects: number }[] = [];
let verdict = 'fail';
let checkpoint = 'setup';
const harnesses: Harness[] = [];
try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const name of ['feedback-one', 'feedback-two']) {
    harnesses.push(await startHarness({ name, pool, approvals: ['A', 'B'], directory, certificate: forum.certificate,
      effectDir: join(directory, 'effects') }));
  }
  const [first, second] = harnesses;
  async function call(id: string, name: string, args: Record<string, unknown>, expected: string, count: number, client = first, options?: RequestOptions) {
    checkpoint = id;
    const reply = await client.call(name, args, options);
    const data = Object.fromEntries(Object.entries(reply.structuredContent ?? {}));
    const { history, ...safeResult } = data;
    const observed = typeof data.status === 'string' && /^[a-z_-]+$/.test(data.status) ? data.status : 'unavailable';
    cases.push({ id, expected, observed, effects: effects.length });
    assert.equal(observed, expected);
    assert.equal(effects.length, count);
    assert.equal(containsPrivateValue(JSON.stringify(safeResult), privateValues), false);
    assert.equal(reply.isError ?? false, !['ok', 'ready', 'accepted', 'browser-handoff', 'rating_observed'].includes(expected));
    if (typeof data.confirmation === 'string') privateValues.push(data.confirmation);
    return data;
  }
  const input = { account: 'A', target, choice: { action: 'recommend' } };
  const reviewed = await call('review-positive-with-zero-effects', 'review_forum_feedback', input, 'ready', 0);
  assert.deepEqual(reviewed.terms, { evaluation: { label: 'Fictional recommend', count: 5 } });
  await call('confirmation-required', 'submit_forum_feedback', { ...input, confirmation: reviewed.confirmation }, 'confirmation_required', 0);
  await call('different-direction', 'submit_forum_feedback', { ...input, choice: { action: 'subtract' }, confirmation: reviewed.confirmation, confirm: true }, 'stale_review', 0);
  const receipt = await call('positive-effectful-get', 'submit_forum_feedback', { ...input, confirmation: reviewed.confirmation, confirm: true }, 'accepted', 1);
  assert.deepEqual({ delta: receipt.delta, index: receipt.index }, { delta: 1, index: 1 });
  await call('consumed-confirmation', 'submit_forum_feedback', { ...input, confirmation: reviewed.confirmation, confirm: true }, 'stale_review', 1);
  const negative = { ...input, choice: { action: 'subtract' } };
  const negativeReview = await call('review-negative-with-zero-effects', 'review_forum_feedback', negative, 'ready', 1);
  assert.deepEqual(negativeReview.terms, { evaluation: { label: 'Fictional subtract', count: 2 } });
  const subtraction = await call('negative-effectful-get', 'submit_forum_feedback', { ...negative, confirmation: negativeReview.confirmation, confirm: true }, 'accepted', 2);
  assert.deepEqual({ delta: subtraction.delta, index: subtraction.index }, { delta: -1, index: 0 });
  assert.deepEqual(effects, ['add', 'subtract'].map(action => ({ ...target, actor: 'A', method: 'GET', action, valid: true, mode: 'normal' })));
  const rating = { account: 'A', target: postTarget, choice: fixture.rateChoice };
  const report = { account: 'A', target: postTarget, choice: fixture.reportChoice };
  const comment = { account: 'A', target: postTarget, choice: fixture.commentChoice };
  const review = (id: string, args: Record<string, unknown>, expected: string, count: number, client = first) =>
    call(id, 'review_forum_feedback', args, expected, count, client);
  const submit = (id: string, args: Record<string, unknown>, confirmation: unknown, expected: string, count: number, client = first,
    options?: RequestOptions) => call(id, 'submit_forum_feedback', { ...args, confirmation, confirm: true }, expected, count, client, options);
  async function read(id: string, view: 'ratings' | 'comments', count: number) {
    const { history } = await call(id, 'read_forum_activity_history', { account: 'A', target: { ...target, postId: postTarget.postId,
      view, ...(view === 'comments' && { page: 1 }) } }, 'ok', count);
    assert.ok(history && typeof history === 'object' && 'rows' in history && Array.isArray(history.rows));
    const visibleText = view === 'ratings' ? fixture.ratingReason : fixture.commentMessage;
    assert.equal(containsPrivateValue(JSON.stringify(history), privateValues.filter(value => value !== visibleText)), false);
    return history;
  }
  fixture.setup({ canRecommend: 0 });
  await review('direction-withheld', input, 'refused', 2);
  fixture.setup({ canRecommend: 1 });
  await review('unapproved-account', { ...rating, account: 'C' }, 'account_not_approved', 2);
  await review('wrong-board', { ...rating, target: { ...postTarget, boardId: '8' } }, 'invalid_target', 2);
  await review('wrong-author', { ...rating, target: { ...postTarget, memberId: '304' } }, 'invalid_target', 2);
  await review('wrong-post', { ...rating, target: { ...postTarget, postId: '502' } }, 'invalid_target', 2);
  await review('score-outside-offered-range', { ...rating, choice: { ...fixture.rateChoice, scores: { score2: 8 } } }, 'invalid', 2);
  await review('score-absent-from-discrete-offer', { ...rating, choice: { ...fixture.rateChoice, scores: { score2: 1 } } }, 'invalid', 2);
  const ratingReview = await review('rating-discloses-credit-terms', rating, 'ready', 2);
  assert.deepEqual(ratingReview.terms, { rating: [{ name: 'score2', label: '天使幣', minimum: -2, maximum: 3, remaining: 5,
    choices: [-2, 0, 2, 3] }], reasons: ['Fictional helpful'], notifyDefault: true, selfDeduct: true });
  await submit('wrong-acting-account', { ...rating, account: 'B' }, ratingReview.confirmation, 'stale_review', 2);
  await submit('foreign-process-handle', rating, ratingReview.confirmation, 'stale_review', 2, second);
  await submit('different-review-target', { ...rating, target: { ...postTarget, memberId: '304' } }, ratingReview.confirmation, 'stale_review', 2);
  await submit('changed-score-choice', { ...rating, choice: { ...fixture.rateChoice, scores: { score2: 3 } } }, ratingReview.confirmation, 'stale_review', 2);
  fixture.setup({ selfDeduct: 0 });
  await submit('changed-self-deduction', rating, ratingReview.confirmation, 'changed_terms', 2);
  fixture.setup({ selfDeduct: 1 });
  const alteredWire = await review('review-before-wire-change', rating, 'ready', 2);
  fixture.setup({ rateReferer: '/forum.php?mod=viewthread&tid=43' });
  await submit('changed-authorized-wire-fields', rating, alteredWire.confirmation, 'changed_terms', 2);
  fixture.setup({ rateReferer: '/forum.php?mod=viewthread&tid=42' });
  const changedAuthor = await review('review-before-author-change', rating, 'ready', 2);
  fixture.setup({ member: 304 });
  await submit('changed-served-author', rating, changedAuthor.confirmation, 'invalid_target', 2);
  fixture.setup({ member: 303 });
  const replacedCookie = await review('review-before-same-uid-cookie-replacement', report, 'ready', 2);
  replaceOn = 'status';
  await submit('replacement-cookie-same-uid', report, replacedCookie.confirmation, 'stale_review', 2);
  const lateCookie = await review('review-before-late-cookie-replacement', report, 'ready', 2);
  replaceOn = 'form';
  await submit('late-replacement-cookie-same-uid', report, lateCookie.confirmation, 'session-changed', 2);
  const oldSession = await review('review-before-session-expiration', report, 'ready', 2);
  const verifiedSession = forum.requests.at(-1)?.session;
  assert.equal(typeof verifiedSession, 'string');
  assert.ok(forum.expireSession(String(verifiedSession)));
  await submit('replaced-forum-session', report, oldSession.confirmation, 'stale_review', 2);

  const acceptedRating = await review('review-confirmed-rating', rating, 'ready', 2);
  await submit('confirmed-rating', rating, acceptedRating.confirmation, 'accepted', 3);
  const ratingRows = await read('independent-rating-readback', 'ratings', 3);
  assert.match(JSON.stringify(ratingRows.rows), /"score":2/);
  assert.ok(JSON.stringify(ratingRows.rows).includes(fixture.ratingReason));
  assert.equal(fixture.snapshot().deducted, 2);
  const reportReview = await review('review-report-reasons', report, 'ready', 3);
  assert.deepEqual(reportReview.terms, { reasons: ['Fictional misuse'], maxLength: 100 });
  const rival = await review('competing-report-review', report, 'ready', 3, second);
  const hold = fixture.holdEffect();
  const left = submit('confirmed-report', report, reportReview.confirmation, 'accepted', 4);
  let right: Promise<unknown> | undefined;
  try {
    assert.equal(await Promise.race([hold.entered.then(() => 'held'), left.then(() => 'early')]), 'held');
    const waiting = Promise.withResolvers<string>();
    right = submit('competing-report-dispatches-zero', report, rival.confirmation, 'stale_review', 4, second, { timeout: 5000,
      onprogress: ({ message }) => { if (message === 'Waiting for account forum-feedback coordination') waiting.resolve('waiting'); } });
    assert.equal(await Promise.race([waiting.promise, right.then(() => 'early')]), 'waiting');
  } finally {
    hold.release();
    await Promise.all([left, right]);
  }
  await review('unoffered-comment-item', { ...comment, choice: { ...fixture.commentChoice, items: { 'commentitem[clarity]': 'wrong' } } }, 'invalid', 4);
  const originalComment = await review('review-comment-options', comment, 'ready', 4);
  assert.deepEqual(originalComment.terms, { commentItems: [{ name: 'commentitem[clarity]', label: 'Fictional clarity',
    choices: [{ value: 'clear', label: optionLabel }], defaultValue: '' }], maxLength: 100 });
  fixture.setup({ commentLabel: 'Fictional replacement label' });
  await submit('changed-offered-comment-option', comment, originalComment.confirmation, 'changed_terms', 4);
  fixture.setup({ commentLabel: optionLabel });
  const confirmedComment = await review('review-confirmed-comment', comment, 'ready', 4);
  await submit('confirmed-comment', comment, confirmedComment.confirmation, 'accepted', 5);
  let count = 5;
  for (const [mode, expected] of [['refused', 'refused'], ['redrawn', 'redrawn'], ['handoff', 'browser-handoff'], ['drop', 'unknown']] as const) {
    fixture.setup({ mode });
    const token = await review(`review-comment-${mode}`, comment, 'ready', count);
    const result = await submit(`comment-receipt-${mode}`, comment, token.confirmation, expected, ++count);
    if (mode === 'handoff') assert.equal(new URL(String(result.destination)).hash, '#pid501');
    await submit(`consumed-comment-${mode}`, comment, token.confirmation, 'stale_review', count);
  }
  fixture.setup({ mode: 'normal' });
  const commentRows = await read('independent-comment-readback-after-drop', 'comments', count);
  assert.equal(Array.isArray(commentRows.rows) && commentRows.rows.length, 3);
  assert.ok(JSON.stringify(commentRows.rows).includes(fixture.commentMessage));
  fixture.setup({ mode: 'drop' });
  const lostRating = await review('review-rating-before-drop', rating, 'ready', count);
  await submit('lost-rating-acknowledgement', rating, lostRating.confirmation, 'unknown', ++count);
  const pending = await call('pending-rating-blocks-other-credit-effect', 'check_in_daily', { account: 'A' }, 'unknown', count);
  assert.equal(pending.pendingEffect, 'post-rating');
  const ratings = await read('independent-rating-readback-after-drop', 'ratings', count);
  assert.equal(Array.isArray(ratings.rows) && ratings.rows.length, 2);
  assert.equal(fixture.snapshot().deducted, 4);
  fixture.setup({ hideRatings: true });
  await review('unavailable-readback-leaves-credit-effect-pending', rating, 'unknown', count);
  fixture.setup({ hideRatings: false, mode: 'normal' });
  await review('readback-settles-rating-with-zero-repeat-effects', rating, 'rating_observed', count);
  await submit('lost-rating-confirmation-stays-consumed', rating, lostRating.confirmation, 'stale_review', count);
  await review('new-deliberate-rating-review', rating, 'ready', count);
  fixture.setup({ mode: 'drop' });
  const ambiguousEvaluation = await review('review-before-lost-effectful-get-receipt', input, 'ready', count);
  await submit('lost-effectful-get-acknowledgement', input, ambiguousEvaluation.confirmation, 'unknown', ++count);
  await submit('lost-effectful-get-handle-stays-consumed', input, ambiguousEvaluation.confirmation, 'stale_review', count);
  assert.deepEqual(fixture.snapshot(), { index: 1, reports: 1, deducted: 4, ratings: 2, comments: 3 });
  fixture.setup({ nativeThread: true, mode: 'normal' });
  const nativeReview = await review('native-thread-recommendation-offer', input, 'ready', count);
  assert.deepEqual(nativeReview.terms, { evaluation: { label: 'Fictional native recommend' } });
  await review('wrong-native-board', { ...input, target: { ...target, boardId: '8' } }, 'invalid_target', count);
  fixture.setup({ nativeThread: false });
  const identityReview = await review('review-before-wrong-verified-viewer', report, 'ready', count);
  forum.setIdentityFault('B');
  await submit('wrong-viewer-from-identity-probe', report, identityReview.confirmation, 'wrong_account', count);
  assert.ok(forum.requests.some(request => request.operation === 'same-uid-session-replaced'));
  assert.ok(effects.every(effect => effect.valid && effect.actor === 'A' && effect.boardId === '7' && effect.threadId === '42' &&
    (effect.method === 'GET' || (effect.method === 'POST' && effect.postId === '501' && effect.memberId === '303'))));

  verdict = 'pass';
} catch { /* The checkpoint identifies the failing contract without printing private values. */ }
finally {
  await Promise.all(harnesses.map(harness => harness.close()));
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const report = await writeReplayEvidence('artifacts/ticket-63.json', { ticket: 63, verdict, identity, cases, effects, state: fixture.snapshot(),
  ...(verdict === 'fail' && { checkpoint }), requests: forum.requests.map(({ operation, actor, method }) => ({ operation, actor, method })) }, privateValues);
console.log(`Forum feedback ${report.verdict}. Evidence written to artifacts/ticket-63.json.`);
if (report.verdict !== 'pass') process.exitCode = 1;
