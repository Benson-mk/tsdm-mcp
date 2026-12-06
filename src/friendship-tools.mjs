import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createNoticeClient } from 'tsdm-sdk';
import { z } from 'zod';
import { accountInput, contactResult, groupInput, memberClient, readOnly } from './contacts-tools.mjs';
import { forumClient } from './discovery-tools.mjs';
import { createFriendshipAttempts } from './friendship-attempts.mjs';
import { sendAnnotations } from './send-evidence.mjs';
const memberId = z.string().regex(/^[1-9]\d*$/);
const common = { account: accountInput, memberId, groupId: groupInput.optional() };
const send = z.strictObject({ ...common, mode: z.literal('send'), note: z.string().refine((value) => [...value].length <= 30).optional() });
const approve = z.strictObject({ ...common, mode: z.literal('approve'), noticeId: memberId });
const selection = z.discriminatedUnion('mode', [send, approve]);
const reviewInput = z.strictObject({ ...common, mode: z.enum(['send', 'approve']), note: send.shape.note, noticeId: memberId.optional() });
const authorization = {
    confirm: z.boolean().optional().describe('Set true after the member deliberately authorizes this exact review.'),
    confirmation: z.string().max(200).optional().describe('Opaque value from review_friend_request in this harness.'),
};
const costSchema = z.strictObject({ amount: z.int().nonnegative(), currency: z.string().trim().min(1).max(40) });
const dialogSchema = z.object({
    ok: z.literal(1), type: z.literal('form'), form: z.literal('friendadd'), schema: z.number().min(17),
    submit: z.object({ method: z.literal('POST') }),
    gid: z.object({ choices: z.array(z.object({ value: groupInput, label: z.string().trim().min(1) })).min(1) }),
    note: z.object({ name: z.literal('note'), max: z.int().nonnegative() }).nullish(),
    cost: costSchema.nullish(),
});
const reviewLifetime = 5 * 60_000;
function dialogURL(origin, peer, mode) {
    const url = new URL('/home.php', origin);
    url.search = new URLSearchParams({ mod: 'spacecp', ac: 'friend', op: 'add', uid: peer,
        ...(mode === 'approve' && { from: 'notice' }) }).toString();
    return url;
}
function approvalAddress(nodes, expected) {
    for (const node of nodes) {
        if (node.kind === 'text')
            continue;
        if (node.kind === 'element' && node.tag === 'a' && node.attributes.href) {
            const actual = URL.parse(node.attributes.href, expected.origin);
            if (actual && actual.origin === expected.origin && !actual.username && !actual.password && !actual.hash &&
                actual.pathname === expected.pathname && actual.searchParams.size === expected.searchParams.size &&
                [...expected.searchParams].every(([key, value]) => actual.searchParams.get(key) === value))
                return actual.href;
        }
        const childAddress = approvalAddress(node.children, expected);
        if (childAddress)
            return childAddress;
    }
}
async function incomingRequests(options, uid) {
    const poll = await createNoticeClient(options).pollUnreadNotices({ since: 0, coverage: 'account' });
    const requests = poll.rows.flatMap((row) => {
        const peer = row.authorId;
        if (row.type !== 'friend' || !peer || peer === uid || !memberId.safeParse(peer).success)
            return [];
        const address = approvalAddress(row.body, dialogURL(options.origin, peer, 'approve'));
        return address ? [{ noticeId: row.id, memberId: peer, address }] : [];
    });
    return { requests, coverage: poll.accountCoverage, stop: poll.stop, window: poll.window };
}
function parseDialog(body) {
    try {
        const json = JSON.parse(body);
        const parsed = dialogSchema.safeParse(json);
        if (!parsed.success || typeof json !== 'object' || json === null)
            return;
        // Credit terms outside the supported structured cost field require native review.
        if (Object.keys(json).some((key) => key !== 'cost' && /cost|credit|price|charge|fee/i.test(key)))
            return;
        const ids = parsed.data.gid.choices.map(({ value }) => value);
        if (new Set(ids).size === ids.length)
            return parsed.data;
    }
    catch {
        return;
    }
}
export function registerFriendshipTools(server, access, config) {
    const withAttempt = createFriendshipAttempts(access, config);
    const signingKey = randomBytes(32);
    const sign = (value) => createHmac('sha256', signingKey).update(JSON.stringify(value)).digest('hex');
    const matches = (signed, expected) => timingSafeEqual(Buffer.from(signed, 'hex'), Buffer.from(expected, 'hex'));
    server.registerTool('list_incoming_friend_requests', {
        description: 'Find exact approval notices in the selected account’s unread notifications without marking them read.',
        annotations: readOnly, inputSchema: { account: accountInput },
    }, async ({ account }) => contactResult(await access.withVerifiedAccount(account, async (options, uid) => {
        const { window, requests, ...inbox } = await incomingRequests(options, uid);
        return { status: window === 'unknown' ? 'scan_unavailable' : 'ok', account, uid,
            requests: requests.map(({ noticeId, memberId }) => ({ noticeId, memberId })), ...inbox };
    })));
    async function act(choice, request, confirmation) {
        const { account, memberId, mode, groupId } = choice;
        const note = choice.mode === 'send' ? choice.note ?? '' : undefined;
        const noticeId = choice.mode === 'approve' ? choice.noticeId : undefined;
        const target = { account, memberId, mode, ...(noticeId && { noticeId }) };
        const token = confirmation?.match(/^(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/);
        if (confirmation !== undefined && (!token || Number(token[1]) <= Date.now()))
            return { status: 'stale_review', ...target };
        return withAttempt(account, memberId, request, async (generation, consume) => access.withVerifiedAccount(account, async (options, uid) => {
            const base = { ...target, uid };
            const result = (status) => ({ status, ...base });
            const session = options.session();
            if (!session || request.signal.aborted)
                return result('not_dispatched');
            const expires = token ? Number(token[1]) : Date.now() + reviewLifetime;
            const binding = sign([expires, options.origin, account, uid, session.continuity, memberId, mode, noticeId, groupId, note, generation]);
            if (token && !matches(token[2], binding))
                return result('stale_review');
            if (uid === memberId)
                return result('invalid');
            let observedAddress;
            if (noticeId) {
                const inbox = await incomingRequests(options, uid);
                observedAddress = inbox.requests.find((row) => row.noticeId === noticeId && row.memberId === memberId)?.address;
                if (!observedAddress) {
                    return result(inbox.coverage === 'exhausted' ? 'request_not_visible' : 'scan_unavailable');
                }
            }
            const person = await forumClient(options).lookupMember({ id: memberId });
            if (person.kind !== 'member')
                return result(person.kind);
            if (person.account.kind !== 'member' || person.account.id !== uid || person.member.id !== memberId)
                return result('stale');
            const member = person.member;
            const native = observedAddress ? new URL(observedAddress) : dialogURL(options.origin, memberId, mode);
            let dialog;
            let prepared;
            let attempted = false;
            let handoff = false;
            const client = memberClient(options, (transport) => ({
                async request(url, operation) {
                    if (request.signal.aborted)
                        throw new Error('Friendship operation was interrupted.');
                    const route = new URL(url);
                    const isFriend = route.pathname === native.pathname && route.searchParams.get('ac') === 'friend';
                    if (operation.effect === true || operation.method === 'POST') {
                        // The installed SDK supports only a qualified POST. Treat a GET marked as an effect as a write and stop it.
                        if (!isFriend || operation.method !== 'POST' || operation.effect !== true || !dialog ||
                            new Set(route.searchParams.keys()).size !== route.searchParams.size ||
                            [...native.searchParams].some(([key, value]) => key !== 'from' && route.searchParams.get(key) !== value)) {
                            throw new Error('Unsupported friendship effect.');
                        }
                        const fields = new URLSearchParams(operation.body);
                        const selected = fields.get('gid');
                        if (!selected || (groupId !== undefined && groupId !== selected) ||
                            (mode === 'send' && (fields.get('note') !== note || [...(note ?? '')].length > (dialog.note?.max ?? 0)))) {
                            prepared = result('invalid_choice');
                            throw new Error('Invalid friendship choice.');
                        }
                        const terms = { cost: dialog.cost ?? null, groupId: selected,
                            groups: dialog.gid.choices.map(({ value, label }) => ({ id: value, label })) };
                        const signature = sign([binding, member, terms, observedAddress, dialog.note?.max ?? null, route.pathname, [...route.searchParams].sort()]);
                        if (!token) {
                            prepared = { ...result('ready'), member, ...(note !== undefined && { note }), terms,
                                expiresAt: new Date(expires).toISOString(), confirmation: `${expires}.${binding}.${signature}` };
                            throw new Error('Friendship review stops before submission.');
                        }
                        if (expires <= Date.now() || !matches(token[3], signature)) {
                            prepared = result(expires <= Date.now() ? 'stale_review' : 'changed_terms');
                            throw new Error('Friendship review no longer applies.');
                        }
                        consume();
                        attempted = true;
                        return transport.request(url, operation);
                    }
                    if (isFriend && (['formhash', 'addsubmit', 'add2submit'].some((key) => route.searchParams.has(key)) ||
                        [...native.searchParams].some(([key, value]) => route.searchParams.get(key) !== value))) {
                        throw new Error('Unqualified friendship dialog.');
                    }
                    const response = await transport.request(url, operation);
                    if (isFriend && response.status === 200)
                        dialog = parseDialog(response.body);
                    if (isFriend) {
                        handoff = response.headers?.['cf-mitigated'] === 'challenge' ||
                            (response.status === 200 && !dialog && /<form\b|"type"\s*:\s*"form"/i.test(response.body));
                    }
                    return response;
                },
            }));
            const effect = choice.mode === 'send'
                ? await client.sendFriendRequest({ accountId: uid, memberId, groupId, note })
                : await client.approveFriendRequest({ accountId: uid, noticeURL: native.href, groupId });
            if (prepared)
                return prepared;
            if (!attempted && handoff)
                return { ...result('browser_handoff'), handoff: native.href };
            if (token && !attempted && dialog && effect.kind === 'invalid')
                return result('changed_terms');
            if (attempted && !['request-sent', 'approved', 'pending', 'already-friends', 'refused'].includes(effect.kind)) {
                return { ...result('unknown'), nextStep: 'read_current_friends' };
            }
            return result(effect.kind);
        }));
    }
    server.registerTool('review_friend_request', {
        description: 'Review the exact member, offered group, optional send note and any disclosed cost before sending or approving a friendship request.',
        annotations: readOnly, inputSchema: reviewInput,
    }, async (choice, request) => {
        const parsed = selection.safeParse(choice);
        return contactResult(parsed.success ? await act(parsed.data, request) : { status: 'invalid_choice' });
    });
    server.registerTool('send_friend_request', {
        description: 'Send one friendship request after explicit confirmation of the reviewed recipient, choices and terms.',
        annotations: sendAnnotations, inputSchema: send.omit({ mode: true }).extend(authorization),
    }, async ({ confirm, confirmation, ...choice }, request) => contactResult(confirm && confirmation
        ? await act({ ...choice, mode: 'send' }, request, confirmation)
        : { status: 'confirmation_required' }));
    server.registerTool('approve_friend_request', {
        description: 'Approve one exact incoming request on the selected account after explicit confirmation of its review.',
        annotations: sendAnnotations, inputSchema: approve.omit({ mode: true }).extend(authorization),
    }, async ({ confirm, confirmation, ...choice }, request) => contactResult(confirm && confirmation
        ? await act({ ...choice, mode: 'approve' }, request, confirmation)
        : { status: 'confirmation_required' }));
}
