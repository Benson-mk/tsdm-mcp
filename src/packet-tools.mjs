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
  if (view.kind !== 'thread-packet') return { status: view.kind === 'packet-handoff' ? 'unavailable' : view.kind };
  const packet = view.packetId ? { packetId: view.packetId } : {};
  if (view.mine) return { status: 'already-claimed', ...packet, ...share(view.mine.amount, view.unit) };
  // Native views may describe a reply requirement even when there is no evidence of a qualifying reply.
  if (view.why === 'needreply' || (view.requiresReply && !view.packetId)) {
    return { status: 'ineligible', ...packet, reason: 'reply_required' };
  }
  if (view.canClaim) return { status: 'available', ...packet };
  return { status: ['closed', 'expired', 'withdrawn', 'done'].includes(view.state) ? 'unavailable' : 'ineligible', ...packet };
}

async function readClaimRecord(client, marker) {
  if (marker.kind === 'thread-packet') {
    const view = await client.readThreadPacket(marker.threadId);
    if (marker.packetId && view.kind === 'thread-packet' && view.packetId === marker.packetId && view.mine) {
      return { status: 'claim-observed', packetId: view.packetId, ...share(view.mine.amount, view.unit) };
    }
  }
  if (marker.kind === 'award-packet') {
    const records = await client.readAwardDetails(marker.threadId);
    if (records.kind === 'award-details' && records.records.some(({ memberId }) => memberId === marker.uid)) {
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
    if ((path === 'daily') === Boolean(threadId)) return { status: 'invalid-input', ...base };
    const client = createPacketClient(options);
    if (path === 'thread') {
      const { status, ...facts } = inspectThread(await client.readThreadPacket(threadId));
      return { status, ...base, ...facts };
    }
    if (path === 'award') {
      const detail = await client.readAwardDetails(threadId);
      if (detail.kind !== 'award-details') return { status: detail.kind, ...base };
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
  }, async ({ account, path, threadId, awardURL, password }, { signal }) => {
    let unresolved;
    const result = await withCreditEffect(accountAccess, { account, signal,
      async reconcile(options, uid, marker) {
        const kind = `${path}-packet`;
        if (marker.kind !== kind || marker.threadId !== threadId) return;
        if (path === 'award' && (!awardURL || marker.linkHash !== createHash('sha256').update(awardURL).digest('hex'))) return;
        const record = await readClaimRecord(createPacketClient(options), { ...marker, uid });
        if (record?.status === 'claim-observed') {
          const { status, ...facts } = record;
          return { status, account, uid, path, threadId, ...facts };
        }
        const { status = 'unknown', pendingEffect = marker.kind, ...facts } = record ?? {};
        unresolved = { status, account, uid, path, ...(threadId && { threadId }), ...facts, pendingEffect };
      },
    }, async (options, uid, guard) => {
      const base = { account, uid, path, ...(threadId && { threadId }) };
      if ((path === 'daily') === Boolean(threadId) || (path === 'award') !== Boolean(awardURL) ||
          (password !== undefined && path !== 'thread')) return { status: 'invalid-input', ...base };
      const marker = { kind: `${path}-packet`, ...(threadId && { threadId }) };
      const client = createPacketClient({ ...options, transport: guard.transport(marker) });
      const facts = {};
      let prepared;
      if (path === 'daily') {
        const offer = await client.readDaily();
        if (offer.kind !== 'daily-packet') return { status: offer.kind === 'daily-unavailable' ? 'unavailable' : offer.kind, ...base };
        marker.day = facts.day = offer.day;
        prepared = client.prepareDaily(offer);
      } else if (path === 'thread') {
        const view = await client.readThreadPacket(threadId);
        const { status, ...details } = inspectThread(view);
        if (status !== 'available') return { status, ...base, ...details };
        Object.assign(facts, details);
        if (view.packetId) marker.packetId = view.packetId;
        prepared = client.prepareClaim(view);
      } else {
        marker.linkHash = createHash('sha256').update(awardURL).digest('hex');
        prepared = client.prepareAwardClaim(threadId, awardURL);
      }
      if (prepared.kind !== 'packet-ready') return { status: prepared.kind, ...base, ...facts };
      const claimed = await client.submit(prepared.form, password);
      if (['claimed', 'already-claimed', 'refused'].includes(claimed.kind)) {
        guard.settle();
        return { status: claimed.kind, ...base, ...facts, ...share(claimed.amount, claimed.unit) };
      }
      if (!guard.dispatched) return { status: claimed.kind, ...base, ...facts };
      const record = await readClaimRecord(client, { ...marker, uid });
      if (record) {
        const { status, ...observed } = record;
        if (status === 'claim-observed') guard.settle();
        return { status, ...base, ...facts, ...observed };
      }
      return { status: 'unknown', ...base, ...facts, pendingEffect: marker.kind };
    });
    return toolResult(unresolved ?? result);
  });
}
