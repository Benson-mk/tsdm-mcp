import { createCreditsClient } from 'tsdm-sdk';
import { z } from 'zod';
import { accountInput, readOnly } from './contacts-tools.mjs';
import { nativePacketOffer, observedPacket, packetCreditTitle, packetSettings, quotePacket } from './packet-publication-terms.mjs';
import { sendAnnotations } from './send-evidence.mjs';
import { createSpecialReview, specialAuthorization, specialCreationResult, specialResult } from './special-review.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const draft = z.strictObject({ account: accountInput, boardId: id, subject: z.string().min(1), message: z.string().min(1),
    categoryId: id.optional(), settings: packetSettings });
function editorURL(origin, boardId) {
    return new URL(`/forum.php?mod=post&action=newthread&fid=${boardId}&specialextra=hongbao`, origin).href;
}
function verifiedBalance(options, uid) {
    return createCreditsClient(options).readCreditBalance().then((result) => {
        if (result.kind !== 'credit-balance' || result.memberId !== uid)
            return;
        const matching = result.credits.filter(({ title }) => packetCreditTitle.test(title));
        if (matching.length !== 1)
            return;
        const { id, value } = matching[0];
        if (!id || !Number.isSafeInteger(value) || value < 0)
            return;
        return { credit: { id, title: '天使币', unit: 'tsb' }, value };
    });
}
async function readPacket(options, uid, boardId, threadId) {
    const session = options.session();
    if (!session)
        return;
    const target = new URL(`/forum.php?mod=viewthread&tid=${threadId}`, options.origin);
    target.searchParams.set('tsdmapp', 'json');
    target.searchParams.set('nodoc', '1');
    const url = target.href;
    try {
        const response = await options.transport.request(url, { method: 'GET', fresh: true, session });
        if (response.status !== 200 || response.redirect !== 'none' || response.url !== url)
            return;
        return observedPacket(response.body, uid, boardId, threadId);
    }
    catch {
        return undefined;
    }
}
function exactPublicationEffect(options, boardId, guard, marker) {
    const transport = guard.transport(marker);
    return { request(url, request) {
            const address = new URL(url);
            const query = address.searchParams;
            const fields = new URLSearchParams(request.body);
            if (request.method !== 'POST' || !request.effect || address.origin !== options.origin || address.pathname !== '/forum.php' ||
                query.get('mod') !== 'post' || query.get('action') !== 'newthread' || query.get('fid') !== boardId ||
                query.get('topicsubmit') !== 'yes' || fields.get('specialextra') !== 'hongbao' || fields.get('special') !== '127') {
                throw new Error('Unqualified red-packet publication effect.');
            }
            return transport.request(url, request);
        } };
}
const rawEditor = z.looseObject({ hongbao: z.looseObject({}).nullish(), price: z.unknown().optional() });
const money = z.object({ amount: z.int().nonnegative(), currency: z.string().trim().min(1).max(40) });
const ordinaryPrice = z.object({ input: z.object({ name: z.literal('price'), value: z.union([z.literal(''), z.literal('0'), z.literal(0)]) }) });
function separatePostingCharge(body) {
    let input;
    try {
        input = JSON.parse(body);
    }
    catch {
        return { charge: null };
    }
    const editor = rawEditor.safeParse(input);
    if (!editor.success)
        return { charge: null };
    const { hongbao, price, ...general } = editor.data;
    if (price != null && !ordinaryPrice.safeParse(price).success)
        return { charge: null };
    for (const block of [general, hongbao ?? {}]) {
        for (const [name, value] of Object.entries(block)) {
            if (value == null || value === 0 || value === '0' || !/^(?:fee|fees|tax|charge|cost|credit_cost)$/i.test(name))
                continue;
            const charge = money.safeParse(value);
            if (!charge.success || charge.data.amount > 0)
                return { charge: charge.success ? charge.data : null };
        }
    }
}
function preparePublication(options, uid, input, guard) {
    return async ({ client, reads }) => {
        const { boardId, subject, message, categoryId, settings } = input;
        const opened = await client.openSpecialThread(boardId, 'red-packet');
        if (opened.kind === 'browser-handoff')
            return { status: 'stop', result: { status: opened.kind, destination: opened.destination } };
        if (opened.kind !== 'post-form')
            return { status: 'stop', result: { status: opened.kind } };
        const destination = editorURL(options.origin, boardId);
        const native = reads.findLast(({ url }) => url === destination);
        const structured = reads.findLast(({ url }) => {
            const address = new URL(url);
            const qualified = address.searchParams.get('tsdmapp') === 'json' && address.searchParams.get('nodoc') === '1';
            address.searchParams.delete('tsdmapp');
            address.searchParams.delete('nodoc');
            return qualified && address.href === destination;
        });
        const charge = structured && separatePostingCharge(structured.body);
        const offer = native && nativePacketOffer(native.body);
        if (!structured || charge || !offer || opened.form.verification.length) {
            return { status: 'stop', result: { status: 'browser-handoff', destination, ...charge } };
        }
        const quote = quotePacket(offer, settings);
        if (!quote)
            return { status: 'stop', result: { status: 'invalid-input' } };
        const before = await verifiedBalance(options, uid);
        if (!before || before.value !== offer.available)
            return { status: 'stop', result: { status: 'browser-handoff', destination } };
        const terms = { ...quote.terms, credit: before.credit };
        if (terms.quotedDebit > before.value)
            return { status: 'stop', result: { status: 'insufficient_credits', terms } };
        return { status: 'ready', terms, async submit() {
                const created = await client.createSpecialThread(opened.form, { subject, message, categoryId,
                    settings: { ...quote.settings, kind: 'red-packet' } });
                if (!guard.dispatched)
                    return specialCreationResult(created);
                const after = await verifiedBalance(options, uid);
                const observedDebit = after?.credit.id === before.credit.id ? before.value - after.value : null;
                const balance = observedDebit !== null && after ? { status: 'observed', before: before.value, after: after.value, observedDebit } :
                    { status: 'unavailable', before: before.value };
                if (created.kind === 'refused' || created.kind === 'challenge-refused') {
                    if (observedDebit === 0)
                        guard.settle();
                    return { status: 'refused', balance };
                }
                if (created.kind === 'moderation')
                    return { status: 'moderation', balance, pendingEffect: 'red-packet-publish' };
                if (created.kind !== 'created')
                    return { status: 'unknown', balance, pendingEffect: 'red-packet-publish',
                        ...(created.kind === 'redisplayed' && { destination: created.destination }), nextStep: 'read_forum_board' };
                const { threadId, postId, url: postURL } = created.post;
                const post = { threadId, postId, postURL };
                const observation = await readPacket(options, uid, boardId, threadId);
                const packet = observation?.packet;
                if (!packet || observation?.postId !== postId || packet.shares !== terms.shares || packet.split !== terms.split ||
                    packet.requireReply !== terms.requireReply || packet.hasPassword !== terms.hasPassword || packet.hasRecipients !== terms.hasRecipients ||
                    (packet.total !== undefined && packet.total !== terms.total) ||
                    (packet.expiresAfterHours !== undefined && packet.expiresAfterHours !== terms.expiresAfterHours)) {
                    return { status: 'unknown', post, balance, pendingEffect: 'red-packet-publish', nextStep: 'read_published_red_packet_thread' };
                }
                const matchesQuote = observedDebit === terms.quotedDebit;
                if (matchesQuote)
                    guard.settle();
                return { status: 'created', post, packet, balance, ...(matchesQuote ? {} : { pendingEffect: 'red-packet-publish' }) };
            } };
    };
}
export function registerPacketPublicationTools(server, access, withCreditEffect) {
    const review = createSpecialReview();
    const run = (account, input, request, confirmation) => {
        const target = { boardId: input.boardId };
        const marker = { kind: 'red-packet-publish', ...target };
        return withCreditEffect(access, { account, request }, (options, uid, guard) => review(options, uid, { account, operation: marker.kind, target, input, confirmation, signal: request.signal }, preparePublication(options, uid, input, guard), {
            // The credit transport records the pending effect and generation together before dispatch.
            generation: guard.packetPublishRevision(marker), dispatch() { },
            effectTransport: exactPublicationEffect(options, input.boardId, guard, marker),
        }));
    };
    server.registerTool('review_red_packet_thread', {
        description: 'Review a red-packet thread’s exact native split, shares, conditions and quoted credit debit.', annotations: readOnly, inputSchema: draft,
    }, async ({ account, ...input }, request) => specialResult(await run(account, input, request)));
    server.registerTool('publish_red_packet_thread', {
        description: 'Publish one red-packet thread after deliberate confirmation of its exact draft and quoted credit terms.',
        annotations: sendAnnotations, inputSchema: draft.extend(specialAuthorization),
    }, async ({ account, confirm, confirmation, ...input }, request) => specialResult(confirm && confirmation
        ? await run(account, input, request, confirmation) : { status: 'confirmation_required' }));
    server.registerTool('read_published_red_packet_thread', {
        description: 'Independently read the acting sender’s exact red-packet thread, packet identity and visible conditions.',
        annotations: readOnly, inputSchema: { account: accountInput, boardId: id, threadId: id },
    }, async ({ account, boardId, threadId }) => specialResult(await access.withVerifiedAccount(account, async (options, uid) => {
        const result = await readPacket(options, uid, boardId, threadId);
        return { status: result ? 'ok' : 'unavailable', account, uid, boardId, threadId, ...result };
    })));
}
