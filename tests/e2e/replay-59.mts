import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { startForum } from './forum.mts';
import { startHarness, writePrivateJson, type Harness } from './harness.mts';
import { activityDraft, createActivityFixture } from './activity-forum.mts';

const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
const [archive] = process.argv.slice(2);
if (!launcher || !archive) throw new Error('Provide the installed launcher and its archive.');
const install = dirname(dirname(await realpath(launcher)));
const version = async (...path: string[]) => JSON.parse(await readFile(join(install, ...path, 'package.json'), 'utf8')).version;
const sha256 = async (file: string | URL) => createHash('sha256').update(await readFile(file)).digest('hex');
const [mcp, sdk, archiveSha256, launcherSha256] = await Promise.all([version(), version('node_modules', 'tsdm-sdk'), sha256(archive), sha256(launcher)]);
const fixtureFiles = Object.fromEntries(await Promise.all(['replay-59.mts', 'activity-forum.mts', 'forum.mts', 'harness.mts']
  .map(async (file) => [file, await sha256(new URL(file, import.meta.url))])));
const directory = await mkdtemp(join(tmpdir(), 'tsdm-mcp-activity-'));
const fixture = createActivityFixture();
const forum = await startForum(directory, { handleRoute: fixture.handleRoute, traceSessions: true });
const cases: unknown[] = [];
const harnesses: Harness[] = [];
const secretValues = [fixture.formHash, ...Object.values(fixture.prefills), fixture.applicationAnswer, fixture.cancellationAnswer, ...Object.values(forum.accounts).flatMap(({ identifier, password }) => [identifier, password])];
const successful = new Set(['ok', 'ready', 'created', 'moderation', 'browser-handoff', 'activity-applied', 'activity-cancelled']);
let checkpoint = 'initialize';
let verdict = 'fail';
let failure: string | undefined;
let unexpectedStderr = false;

async function call(id: string, harness: Harness, tool: string, input: Record<string, unknown>, expected: string, options?: RequestOptions) {
  checkpoint = id;
  const received = await harness.call(tool, input, options);
  assert.ok(received.structuredContent, `Missing structured result for ${tool}`);
  const data = Object.fromEntries(Object.entries(received.structuredContent));
  assert.deepEqual(received.content, [{ type: 'text', text: JSON.stringify(data) }]);
  if (data.status !== expected) cases.push({ id, expected, actualStatus: typeof data.status === 'string' && /^[a-z_-]+$/.test(data.status) ? data.status : 'unrecognized' });
  assert.equal(data.status, expected);
  assert.equal(received.isError ?? false, !successful.has(expected));
  assert.ok(secretValues.every((value) => !JSON.stringify(data).includes(value)));
  const { confirmation, expiresAt: _, destination, postURL, ...safe } = data;
  if (typeof confirmation === 'string') secretValues.push(confirmation);
  cases.push({ id, tool, result: safe, ...(Boolean(destination) && { handoff: true }), ...(Boolean(postURL) && { receiptURL: true }) });
  return data;
}

try {
  const pool = await writePrivateJson(join(directory, 'accounts.json'), { origin: forum.origin, accounts: forum.accounts });
  for (const name of ['activity-one', 'activity-two']) {
    harnesses.push(await startHarness({ name, directory, pool, approvals: ['A', 'B'], certificate: forum.certificate,
      effectDir: join(directory, 'effects') }));
  }
  const [h1, h2] = harnesses;
  checkpoint = 'installed-activity-tools';
  const names = new Set((await h1.listTools()).tools.map(({ name }) => name));
  for (const name of ['review_activity_thread', 'publish_activity_thread', 'read_forum_activity']) assert.ok(names.has(name));
  const review = (id: string, input = activityDraft, expected = 'ready', harness = h1) =>
    call(id, harness, 'review_activity_thread', input, expected);
  const publish = (id: string, confirmation: unknown, expected: string, input = activityDraft, harness = h1, options?: RequestOptions) =>
    call(id, harness, 'publish_activity_thread', { ...input, confirmation, confirm: true }, expected, options);
  const reviewed = await review('review-activity-controls');
  assert.equal(typeof reviewed.confirmation, 'string');
  assert.deepEqual(reviewed.selection, activityDraft.settings);
  assert.ok(JSON.stringify(reviewed.terms).includes('activitycredit'));
  await review('invalid-date-range', { ...activityDraft, settings: { ...activityDraft.settings, endsAt: '2099-05-15 13:30' } }, 'invalid-input');
  await review('unoffered-profile-field', { ...activityDraft, settings: { ...activityDraft.settings, requiredProfileFields: ['other'] } }, 'invalid-input');
  fixture.setProfileFieldReadOnly(true);
  await review('readonly-profile-field', activityDraft, 'invalid-input');
  fixture.setProfileFieldReadOnly(false);
  await call('confirm-flag-required', h1, 'publish_activity_thread', { ...activityDraft, confirmation: reviewed.confirmation }, 'confirmation_required');
  await publish('confirmation-required', undefined, 'confirmation_required');
  await publish('changed-draft', reviewed.confirmation, 'stale_review', { ...activityDraft, settings: { ...activityDraft.settings, place: 'Different room' } });
  await publish('wrong-account', reviewed.confirmation, 'stale_review', { ...activityDraft, account: 'B' });
  await publish('wrong-board', reviewed.confirmation, 'stale_review', { ...activityDraft, boardId: '8' });
  await publish('foreign-harness-confirmation', reviewed.confirmation, 'stale_review', activityDraft, h2);
  fixture.setEditorCredit('6');
  await publish('changed-offered-credit', reviewed.confirmation, 'changed_terms');
  fixture.setEditorCredit('2');
  const feeReview = await review('review-before-new-posting-charge');
  fixture.setEditorFee(4);
  const handoff = await publish('new-actual-posting-charge', feeReview.confirmation, 'browser-handoff');
  assert.deepEqual(handoff.charge, { amount: 4, currency: 'tsb' });
  fixture.setEditorFee();
  const sessionReview = await review('review-before-session-expiration');
  assert.ok(forum.expireSession('session-1'));
  await publish('session-replaced', sessionReview.confirmation, 'stale_review');
  assert.equal(fixture.effects.length, 0);

  const first = await review('first-publish-review');
  const second = await review('competing-publish-review', activityDraft, 'ready', h2);
  const held = fixture.holdEffect();
  const firstSubmit = publish('confirmed-publication', first.confirmation, 'created');
  let competitor: Promise<unknown> | undefined;
  try {
    assert.equal(await Promise.race([held.entered.then(() => 'held'), firstSubmit.then(() => 'completed')]), 'held');
    const waiting = Promise.withResolvers<string>();
    competitor = publish('competing-publication', second.confirmation, 'stale_review', activityDraft, h2, { timeout: 5000,
      onprogress: ({ message }) => { if (message === 'Waiting for account special-thread coordination') waiting.resolve('waiting'); } });
    assert.equal(await Promise.race([waiting.promise, competitor.then(() => 'completed', () => 'failed')]), 'waiting');
  } finally {
    held.release();
    await competitor;
  }
  const published = await firstSubmit;
  assert.equal(published.threadId, '42');
  assert.equal(published.postId, '101');
  assert.equal(fixture.effects.length, 1);
  await publish('consumed-confirmation', first.confirmation, 'stale_review');
  assert.equal(fixture.effects.length, 1);
  const stored = await call('independent-stored-details', h1, 'read_forum_activity', { account: 'A', boardId: '7', threadId: '42' }, 'ok');
  assert.deepEqual(stored.activity, activityDraft.settings);
  assert.deepEqual(fixture.snapshot(), { uid: '101', subject: activityDraft.subject, message: activityDraft.message, settings: activityDraft.settings });
  for (const [mode, outcome] of [['refused', 'refused'], ['moderation', 'moderation'], ['drop', 'unknown']] as const) {
    fixture.setMode(mode);
    const result = await publish(`publish-${mode}`, (await review(`review-${mode}`)).confirmation, outcome);
    if (mode === 'drop') assert.equal(result.nextStep, 'read_forum_board');
  }
  fixture.setMode('normal');
  await call('independent-read-after-lost-publication', h1, 'read_forum_activity', { account: 'A', boardId: '7', threadId: '42' }, 'ok');
  assert.equal(fixture.effects.length, 4);
  checkpoint = 'installed-participation-tools';
  for (const name of ['review_activity_application', 'apply_for_activity', 'review_activity_cancellation', 'cancel_activity_application']) {
    assert.ok(names.has(name));
  }
  const target = { account: 'B', boardId: '7', threadId: '42' };
  const apply = { ...target, fields: { payment: '0', 'field-size': 'large', message: fixture.applicationAnswer, 'date-choice': ['day'] } };
  const cancel = { ...target, fields: { message: fixture.cancellationAnswer } };
  const terms = (value: unknown) => Object.fromEntries(Object.entries(value ?? {}));
  const reviewApply = (id: string, input = apply, expected = 'ready', harness = h1) =>
    call(id, harness, 'review_activity_application', input, expected);
  const submitApply = (id: string, confirmation: unknown, expected: string, input = apply, harness = h1, options?: RequestOptions) =>
    call(id, harness, 'apply_for_activity', { ...input, confirmation, confirm: true }, expected, options);
  const reviewCancel = (id: string, expected = 'ready') => call(id, h1, 'review_activity_cancellation', cancel, expected);
  const submitCancel = (id: string, confirmation: unknown, expected: string) =>
    call(id, h1, 'cancel_activity_application', { ...cancel, confirmation, confirm: true }, expected);
  const readState = async (id: string, expected: boolean, input = target) => {
    const result = await call(id, h1, 'read_forum_activity', input, 'ok');
    assert.deepEqual(result.participation, { applied: expected, canApply: !expected, canCancel: expected });
  };
  await readState('no-application-before-review', false);
  const heldCredits = await reviewApply('positive-credit-hold-requires-native-review', apply, 'browser-handoff');
  assert.equal(terms(heldCredits.terms).participantCredit, 3);
  assert.equal(fixture.effects.length, 4);
  fixture.setParticipationCredit(0);
  const questions = await call('offered-questions-without-private-defaults', h1, 'review_activity_application', target, 'input_required');
  assert.ok(JSON.stringify(questions.terms).includes('Private application note'));
  assert.ok(JSON.stringify(questions.terms).includes('Own expenses'));
  assert.deepEqual(terms(questions.terms).participantCost, 15);
  assert.equal(terms(questions.terms).participantCredit, 0);
  await reviewApply('unoffered-choice', { ...apply, fields: { ...apply.fields, 'field-size': 'foreign' } }, 'invalid-input');
  await call('unoffered-field', h1, 'review_activity_application', { ...apply, fields: { ...apply.fields, unoffered: 'Fictional unknown' } }, 'invalid-input');
  for (const [mode, expected] of [['file', 'browser-handoff'], ['readonly', 'browser-handoff'], ['wrong-post', 'invalid-response'], ['get', 'invalid-response'],
    ['wrong-viewer', 'session-changed']] as const) {
    fixture.setFormMode(mode);
    await reviewApply(`apply-form-${mode}`, apply, expected);
  }
  await call('independent-read-rejects-wrong-viewer', h1, 'read_forum_activity', target, 'session-changed');
  fixture.setFormMode('normal');
  await call('independent-read-rejects-wrong-board', h1, 'read_forum_activity', { ...target, boardId: '8' }, 'invalid-response');
  await reviewCancel('cancellation-without-an-application', 'refused');
  const choices = await reviewApply('review-application-choices');
  assert.equal(choices.selection, undefined);
  assert.equal(terms(choices.terms).openingPostId, '101');
  await submitApply('application-confirmation-required', undefined, 'confirmation_required');
  await submitApply('application-changed-answer', choices.confirmation, 'stale_review', { ...apply,
    fields: { ...apply.fields, 'field-size': 'small' } });
  await submitApply('application-wrong-account', choices.confirmation, 'stale_review', { ...apply, account: 'A' });
  await submitApply('application-wrong-thread', choices.confirmation, 'stale_review', { ...apply, threadId: '43' });
  await submitCancel('apply-confirmation-cannot-cancel', choices.confirmation, 'stale_review');
  fixture.setParticipationCost(19);
  await submitApply('changed-activity-participation-cost', choices.confirmation, 'changed_terms');
  fixture.setParticipationCost();
  const controls = await reviewApply('review-before-question-change');
  fixture.setQuestionTitle('Updated session size');
  await submitApply('changed-served-application-control', controls.confirmation, 'changed_terms');
  fixture.setQuestionTitle('Session size');
  const feeTerms = await reviewApply('review-before-application-charge');
  fixture.setParticipationFee(7);
  const fee = await submitApply('changed-actual-application-charge', feeTerms.confirmation, 'browser-handoff');
  assert.deepEqual(fee.charge, { amount: 7, currency: 'tsb' });
  fixture.setParticipationFee();
  const creditTerms = await reviewApply('review-before-new-credit-hold');
  fixture.setParticipationCredit(4);
  const creditHandoff = await submitApply('changed-credit-hold-stops-confirmation', creditTerms.confirmation, 'browser-handoff');
  assert.equal(terms(creditHandoff.terms).participantCredit, 4);
  fixture.setParticipationCredit(0);
  assert.equal(fixture.effects.length, 4);

  const applyFirst = await reviewApply('first-application-review');
  const applyOther = await reviewApply('competing-application-review', apply, 'ready', h2);
  const heldApplication = fixture.holdEffect();
  const applying = submitApply('confirmed-application', applyFirst.confirmation, 'activity-applied');
  let applicationCompetitor: Promise<unknown> | undefined;
  try {
    assert.equal(await Promise.race([heldApplication.entered.then(() => 'held'), applying.then(() => 'completed')]), 'held');
    const waiting = Promise.withResolvers<string>();
    applicationCompetitor = submitApply('competing-application', applyOther.confirmation, 'stale_review', apply, h2, { timeout: 5000,
      onprogress: ({ message }) => { if (message === 'Waiting for account special-thread coordination') waiting.resolve('waiting'); } });
    assert.equal(await Promise.race([waiting.promise, applicationCompetitor.then(() => 'completed', () => 'failed')]), 'waiting');
  } finally {
    heldApplication.release();
    await applicationCompetitor;
  }
  assert.equal((await applying).attendanceApproval, 'not_established');
  await readState('application-accepted-and-visible', true);
  await readState('application-hidden-from-other-member', false, { ...target, account: 'A' });
  assert.deepEqual(fixture.applications(), ['202']);
  assert.equal(fixture.effects.length, 5);
  fixture.setParticipationCredit(3);
  const refund = await reviewCancel('possible-credit-refund-requires-native-review', 'browser-handoff');
  assert.equal(terms(refund.terms).participantCredit, 3);
  assert.equal(fixture.effects.length, 5);
  fixture.setParticipationCredit(0);
  const cancelReview = await reviewCancel('review-exact-cancellation');
  await call('cancellation-confirm-flag-required', h1, 'cancel_activity_application', { ...cancel, confirmation: cancelReview.confirmation },
    'confirmation_required');
  fixture.setMode('refused');
  await submitCancel('cancellation-forum-refusal', cancelReview.confirmation, 'refused');
  await readState('refused-cancellation-retains-application', true);
  fixture.setMode('normal');
  await submitCancel('confirmed-cancellation', (await reviewCancel('fresh-cancellation-review')).confirmation, 'activity-cancelled');
  await readState('cancellation-removes-application', false);
  assert.deepEqual(fixture.applications(), []);
  fixture.setMode('drop');
  const lost = await reviewApply('review-before-lost-application');
  assert.equal((await submitApply('lost-application-receipt', lost.confirmation, 'unknown')).nextStep, 'read_forum_activity');
  await submitApply('lost-application-cannot-reuse-token', lost.confirmation, 'stale_review');
  await readState('independent-read-after-lost-application', true);
  assert.equal((await submitCancel('lost-cancellation-receipt', (await reviewCancel('review-before-lost-cancellation')).confirmation,
    'unknown')).nextStep, 'read_forum_activity');
  await readState('independent-read-after-lost-cancellation', false);
  assert.deepEqual(fixture.applications(), []);
  assert.deepEqual(fixture.checkedAnswers, [true, true, true, true, true]);
  assert.equal(fixture.effects.length, 9);
  verdict = 'pass';
} catch {
  failure = checkpoint;
} finally {
  for (const harness of harnesses) {
    await harness.close();
    unexpectedStderr ||= harness.stderrBytes() !== 0;
  }
  await forum.close();
  await rm(directory, { recursive: true, force: true });
}
const requests = forum.requests.map(({ session: _, ...safe }) => safe);
const counts = { requests: requests.length, publicationEffects: fixture.effects.filter(({ operation }) => operation === 'publish').length,
  participationEffects: fixture.effects.filter(({ operation }) => operation !== 'publish').length,
  unexpected: requests.filter(({ operation }) => ['unexpected', 'fixture-error', 'unexpected-effect-get'].includes(operation)).length };
if (unexpectedStderr || counts.unexpected) verdict = 'fail';
await mkdir('artifacts', { recursive: true });
const report = JSON.stringify({ ticket: 59, installed: { mcp, sdk, archive: basename(archive), archiveSha256, launcherSha256 }, fixtureFiles,
  verdict, failure, unexpectedStderr, counts, cases, requests, stored: fixture.snapshot(), applications: fixture.applications(), privateAnswersVerified: fixture.checkedAnswers, effects: fixture.effects }, null, 2);
if (secretValues.some((value) => report.includes(value))) throw new Error('Private value in replay report.');
await writeFile('artifacts/ticket-59.json', report + '\n');
console.log(`Ticket #59 replay ${verdict}. Evidence written to artifacts/ticket-59.json.`);
process.exitCode = verdict === 'pass' ? 0 : 1;
