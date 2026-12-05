import { createHash } from 'node:crypto';
import { createPacketClient } from 'tsdm-sdk';
import { z } from 'zod';
import { sendAnnotations } from './send-evidence.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const accountInput = z.string().optional().describe('Select an approved account alias explicitly.');
const targetInput = { account: accountInput, path: z.enum(['daily', 'thread', 'award']), threadId: id.optional() };
const success = new Set(['available', 'claimed', 'already-claimed', 'claim-observed']);
function toolResult(data) {
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }],
        ...(!success.has(data.status) && { isError: true }) };
}
function share(amount, unit) {
    return amount != null && typeof unit === 'string' && unit.trim() ? { amount, creditType: unit } : {};
}
function inspectThread(view) {
    if (view.kind !== 'thread-packet')
        return { status: view.kind === 'packet-handoff' ? 'unavailable' : view.kind };
    const packet = view.packetId ? { packetId: view.packetId } : {};
    if (view.mine)
        return { status: 'already-claimed', ...packet, ...share(view.mine.amount, view.unit) };
    // Native views may describe a reply requirement even when there is no evidence of a qualifying reply.
    if (view.why === 'needreply' || (view.requiresReply && !view.packetId)) {
        return { status: 'ineligible', ...packet, reason: 'reply_required' };
    }
    if (view.canClaim)
        return { status: 'available', ...packet };
    return { status: ['closed', 'expired', 'withdrawn', 'done'].includes(view.state) ? 'unavailable' : 'ineligible', ...packet };
}
async function readClaimRecord(client, marker, uid) {
    if (marker.kind === 'thread-packet') {
        const view = await client.readThreadPacket(marker.threadId);
        if (marker.packetId && view.kind === 'thread-packet' && view.packetId === marker.packetId && view.mine) {
            return { status: 'claim-observed', packetId: view.packetId, ...share(view.mine.amount, view.unit) };
        }
    }
    if (marker.kind === 'award-packet') {
        const records = await client.readAwardDetails(marker.threadId);
        if (records.kind === 'award-details' && records.records.some(({ memberId }) => memberId === uid)) {
            // These records establish a reward on the thread. They carry no exact claim-link identity or denomination.
            return { status: 'unknown', pendingEffect: marker.kind, threadAwardRecordObserved: true };
        }
    }
}
export function registerPacketTools(server, accountAccess, withCreditEffect) {
    server.registerTool('inspect_red_packet', {
        description: 'Inspect the current daily offer, exact thread packet, or the acting member’s award record.',
        annotations: { readOnlyHint: true, openWorldHint: true }, inputSchema: targetInput,
    }, async ({ account, path, threadId }) => toolResult(await accountAccess.withVerifiedAccount(account, async (options, uid) => {
        const base = { account, uid, path, ...(threadId && { threadId }) };
        if (path === 'daily' ? threadId !== undefined : threadId === undefined)
            return { status: 'invalid-input', ...base };
        const client = createPacketClient(options);
        if (path === 'thread' && threadId !== undefined) {
            const { status, ...facts } = inspectThread(await client.readThreadPacket(threadId));
            return { status, ...base, ...facts };
        }
        if (path === 'award' && threadId !== undefined) {
            const detail = await client.readAwardDetails(threadId);
            if (detail.kind !== 'award-details')
                return { status: detail.kind, ...base };
            const observed = detail.records.some(({ memberId }) => memberId === uid);
            return { status: observed ? 'claim-observed' : 'unknown', ...base, threadAwardRecordObserved: observed };
        }
        const offer = await client.readDaily();
        return offer.kind === 'daily-packet' ? { status: 'available', ...base, day: offer.day }
            : { status: offer.kind === 'daily-unavailable' ? 'unavailable' : offer.kind, ...base };
    })));
    server.registerTool('claim_red_packet', {
        description: 'Deliberately claim one daily, thread, or supplied-link award packet as the selected member.',
        annotations: sendAnnotations, inputSchema: { ...targetInput, awardURL: z.string().optional(), password: z.string().optional() },
    }, async ({ account, path, threadId, awardURL, password }, request) => {
        const linkHash = awardURL && createHash('sha256').update(awardURL).digest('hex');
        let marker;
        if (path === 'daily' && !threadId && !awardURL && password === undefined) {
            marker = { kind: 'daily-packet' };
        }
        else if (path === 'thread' && threadId && !awardURL) {
            marker = { kind: 'thread-packet', threadId };
        }
        else if (path === 'award' && threadId && linkHash && password === undefined) {
            marker = { kind: 'award-packet', threadId, linkHash };
        }
        const result = await withCreditEffect(accountAccess, { account, request,
            async onPending(options, uid, pending) {
                const base = { account, uid, path, ...(threadId && { threadId }) };
                if (!marker)
                    return { result: { status: 'invalid-input', ...base } };
                const exact = pending.kind === marker.kind && ('threadId' in pending ? pending.threadId : undefined) === threadId &&
                    ('linkHash' in pending ? pending.linkHash : undefined) === linkHash;
                const record = exact ? await readClaimRecord(createPacketClient(options), pending, uid) : undefined;
                if (record?.status === 'claim-observed') {
                    const { status, ...facts } = record;
                    return { settled: true, result: { status, ...base, ...facts } };
                }
                return { result: { status: 'unknown', ...base, pendingEffect: pending.kind, ...record } };
            },
        }, async (options, uid, guard) => {
            const base = { account, uid, path, ...(threadId && { threadId }) };
            if (!marker)
                return { status: 'invalid-input', ...base };
            const client = createPacketClient({ ...options, transport: guard.transport(marker) });
            const facts = {};
            let prepared;
            if (marker.kind === 'daily-packet') {
                const offer = await client.readDaily();
                if (offer.kind !== 'daily-packet')
                    return { status: offer.kind === 'daily-unavailable' ? 'unavailable' : offer.kind, ...base };
                marker.day = facts.day = offer.day;
                prepared = client.prepareDaily(offer);
            }
            else if (marker.kind === 'thread-packet') {
                const view = await client.readThreadPacket(marker.threadId);
                const { status, ...details } = inspectThread(view);
                if (view.kind !== 'thread-packet' || status !== 'available')
                    return { status, ...base, ...details };
                Object.assign(facts, details);
                if (view.packetId)
                    marker.packetId = view.packetId;
                prepared = client.prepareClaim(view);
            }
            else {
                if (!awardURL)
                    return { status: 'invalid-input', ...base };
                prepared = client.prepareAwardClaim(marker.threadId, awardURL);
            }
            if (prepared.kind !== 'packet-ready')
                return { status: prepared.kind, ...base, ...facts };
            const claimed = await client.submit(prepared.form, password);
            if (claimed.kind === 'claimed' || claimed.kind === 'already-claimed' || claimed.kind === 'refused') {
                guard.settle();
                return { status: claimed.kind, ...base, ...facts, ...share('amount' in claimed ? claimed.amount : undefined, 'unit' in claimed ? claimed.unit : undefined) };
            }
            if (!guard.dispatched)
                return { status: claimed.kind, ...base, ...facts };
            const record = await readClaimRecord(client, marker, uid);
            if (record) {
                const { status, ...observed } = record;
                if (status === 'claim-observed')
                    guard.settle();
                return { status, ...base, ...facts, ...observed };
            }
            return { status: 'unknown', ...base, ...facts, pendingEffect: marker.kind };
        });
        return toolResult(result);
    });
}
