import { createHash, randomUUID } from 'node:crypto';
import { createSpecialThreadClient } from 'tsdm-sdk';
import { z } from 'zod';
import { createReviewedAttempts } from './reviewed-attempts.mjs';
const reviewLifetime = 5 * 60_000;
const maxReviews = 1024;
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const successes = new Set(['ok', 'ready', 'created', 'accepted', 'rating_observed', 'moderation', 'browser-handoff', 'already-voted', 'poll-voted',
    'activity-applied', 'activity-cancelled', 'debate-position-voted', 'debater-voted', 'bounty-answer-selected']);
export const specialAuthorization = {
    confirm: z.boolean().optional().describe('Set true after the user deliberately authorizes this exact review.'),
    confirmation: z.uuid().optional().describe('The confirmation returned by this harness’s review tool.'),
};
export function specialResult(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
        ...(!successes.has(data.status) && { isError: true }) };
}
// Call inside verified-account access. Keep any account or credit lock outside that access.
export function createEffectReview(createClient, { isEffect = (_url, request) => request.effect, effectKey } = {}) {
    const reviews = new Map();
    return async function runSpecialReview(options, uid, call, prepare, attempt) {
        const { account, operation, target, input, signal, confirmation } = call;
        const identity = { account, uid, ...target };
        const result = (status, details) => ({ status, ...identity, ...details });
        const session = options.session();
        if (signal.aborted || !session)
            return result('not_dispatched');
        const credentials = await attempt.credentialProof?.();
        if (attempt.credentialProof && !credentials)
            return result('not_dispatched');
        const binding = fingerprint([options.origin, account, uid, session.continuity, credentials, operation, target, input, attempt.generation]);
        const review = confirmation === undefined ? undefined : reviews.get(confirmation);
        if (confirmation !== undefined && (!review || review.expires <= Date.now() || review.binding !== binding))
            return result('stale_review');
        const reads = [];
        let submitting = false;
        let validated = false;
        let dispatched = false;
        let stop;
        let effect;
        const client = createClient({ ...options, transport: {
                async request(url, request) {
                    if (signal.aborted || options.session()?.continuity !== session.continuity) {
                        if (!dispatched)
                            stop = signal.aborted ? 'not_dispatched' : 'session-changed';
                        throw new Error('Special-thread session ended.');
                    }
                    const address = new URL(url);
                    const headers = new Headers();
                    if (address.searchParams.get('inajax') === '1')
                        headers.set('X-Requested-With', 'XMLHttpRequest');
                    const forwarded = { ...request, headers };
                    if (isEffect(address, request)) {
                        if (!submitting || dispatched || validated)
                            throw new Error('Unexpected or repeated special-thread effect.');
                        if (attempt.credentialProof && await attempt.credentialProof() !== credentials) {
                            stop = 'session-changed';
                            throw new Error('The reviewed session credentials changed.');
                        }
                        if (signal.aborted) {
                            stop = 'not_dispatched';
                            throw new Error('The reviewed effect was cancelled.');
                        }
                        validated = true;
                        effect = effectKey && fingerprint(effectKey(address, request));
                        if (!confirmation || !review)
                            throw new Error('Review ends before effect dispatch.');
                        if (review.expires <= Date.now() || reviews.get(confirmation) !== review) {
                            stop = 'stale_review';
                            throw new Error('Special-thread review is no longer current.');
                        }
                        if (review.effect !== effect) {
                            stop = 'changed_terms';
                            throw new Error('The reviewed effect changed.');
                        }
                        try {
                            attempt.dispatch();
                        }
                        catch (error) {
                            stop = signal.aborted ? 'not_dispatched' : 'coordination_unavailable';
                            throw error;
                        }
                        reviews.delete(confirmation);
                        dispatched = true;
                        return (attempt.effectTransport ?? options.transport).request(url, forwarded);
                    }
                    const response = await options.transport.request(url, forwarded);
                    if (!submitting && response.status === 200)
                        reads.push({ url, body: response.body, response });
                    return response;
                },
            } });
        try {
            const plan = await prepare({ client, reads });
            if (stop || signal.aborted) {
                if (confirmation)
                    reviews.delete(confirmation);
                return result(stop ?? 'not_dispatched');
            }
            if (plan.status === 'stop') {
                if (confirmation)
                    reviews.delete(confirmation);
                return { ...identity, ...plan.result };
            }
            const terms = fingerprint([plan.terms, plan.preview]);
            if (confirmation && review?.terms !== terms) {
                reviews.delete(confirmation);
                return result('changed_terms');
            }
            submitting = true;
            const submitted = await plan.submit();
            if (confirmation)
                reviews.delete(confirmation);
            if (stop)
                return result(stop);
            if (!confirmation && validated && !signal.aborted) {
                const now = Date.now();
                for (const [handle, entry] of reviews)
                    if (entry.expires <= now)
                        reviews.delete(handle);
                if (reviews.size >= maxReviews) {
                    const oldest = reviews.keys().next().value;
                    if (oldest)
                        reviews.delete(oldest);
                }
                const token = randomUUID();
                const expires = now + reviewLifetime;
                reviews.set(token, { expires, binding, terms, effect });
                return result('ready', { terms: plan.terms, ...plan.preview, confirmation: token, expiresAt: new Date(expires).toISOString() });
            }
            return signal.aborted && !dispatched ? result('not_dispatched') : { ...identity, ...submitted };
        }
        catch {
            if (confirmation)
                reviews.delete(confirmation);
            return result(dispatched ? 'unknown' : signal.aborted ? 'not_dispatched' : 'operation_failed');
        }
    };
}
export function createSpecialReview() {
    return createEffectReview(createSpecialThreadClient);
}
export function createSpecialWorkflow(access, config) {
    const approvals = createSpecialReview();
    const withAttempt = createReviewedAttempts(access, config, 'special-thread');
    return ({ request, ...call }, prepare) => withAttempt(call.account, JSON.stringify([call.operation, call.target]), call.target, request, async (generation, dispatch) => access.withVerifiedAccount(call.account, (options, uid) => approvals(options, uid, { ...call, signal: request.signal }, prepare, { generation, dispatch })));
}
export function specialCreationResult(result) {
    if (result.kind === 'created') {
        const { threadId, postId, url: postURL } = result.post;
        return { status: 'created', threadId, postId, postURL };
    }
    if (result.kind === 'redisplayed')
        return { status: 'browser-handoff', destination: result.destination };
    if (result.kind === 'verification-required')
        return { status: result.kind, verification: result.verification };
    if (result.kind === 'uncertain')
        return { status: 'unknown', nextStep: 'read_current_thread' };
    if (result.kind === 'challenge-refused')
        return { status: 'refused', reason: result.kind };
    return { status: result.kind };
}
