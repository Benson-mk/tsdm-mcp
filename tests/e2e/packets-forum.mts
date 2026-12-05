import type { ForumRoute } from './forum.mjs';

export const awardPath = '/plugin.php?id=tsdmbet:awardPacket&action=getaward&tid=70&awardid=11';
export const packetTargets = { 71: { id: '701', gated: false }, 72: { id: '702', gated: true } };
const dailyDay = '20261204';
const token = 'deadbeef';

export function createPacketFixture() {
  const daily = new Set<string>();
  const claimed = new Set<string>();
  let gate: { arrived: () => void; wait: Promise<void> } | undefined;
  let dropThread = false;
  return {
    snapshot: () => ({ daily: [...daily], thread: [...claimed], awards: [] }),
    holdDaily() {
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      gate = { arrived: arrived.resolve, wait: release.promise };
      return { arrived: arrived.promise, release: release.resolve };
    },
    dropNextThreadResponse() { dropThread = true; },
    async handleRoute({ request, response, url, actor, uid, record, answer }: ForumRoute) {
      if (actor === 'guest') return false;
      const query = url.searchParams;
      const tid = query.get('tid');
      const plugin = query.get('id');
      const member = Number(uid);
      if (url.pathname === '/forum.php' && request.method === 'GET' && !query.has('mod')) {
        const offer = !daily.has(actor);
        record('daily-offer', { available: offer });
        answer({ ok: 1, uid: member, type: 'index', schema: 5, formhash: token,
          red_packet: offer ? { entry: 2, dateflag: dailyDay, from: 'Fictional sender', unit: '天使币' } : null });
        return true;
      }
      const packet = (tid === '71' || tid === '72') && packetTargets[tid];
      const key = `${actor}/${tid}`;
      const mine = claimed.has(key);
      if (request.method === 'GET' && url.pathname === '/forum.php' && query.get('mod') === 'viewthread' && packet) {
        record('packet-thread', { threadId: tid, packetId: packet.id, mine, gated: packet.gated });
        const canClaim = !mine && !packet.gated;
        answer({ ok: 1, uid: member, type: 'thread', schema: 18, formhash: token, thread: { tid, special: 127 }, special: {
          type: 'hongbao', packetid: packet.id, status: 'active', need_reply: Number(packet.gated), replied: 0,
          credit: { title: '天使币' }, shares: 4, claimed_shares: Number(mine), remain_shares: 4 - Number(mine),
          mine: mine ? { amount: 3, best: 0, dateline: 1796342500 } : null, can_grab: Number(canClaim),
          why: mine ? 'claimed' : packet.gated ? 'needreply' : '',
          grab: canClaim ? { action: '/plugin.php?id=hongbao:grab', method: 'POST', fields: { tid } } : null,
        } });
        return true;
      }
      if (url.pathname !== '/plugin.php') return false;
      if (request.method === 'GET' && plugin === 'tsdmbet:awardPacket' && tid === '70') {
        if (query.get('action') === 'getaward' && query.get('awardid') === '11') {
          record('award-submit', { threadId: tid, exactLink: true });
          answer('<main>Fictional award destination</main>');
          return true;
        }
        if (query.get('action') === 'showaward') {
          record('award-records', { threadId: tid, actorRecorded: false });
          answer('<table class="pure-table" data-tid="70"><tbody></tbody></table>');
          return true;
        }
      }
      if (request.method !== 'POST' || (plugin !== 'hongbao:daily' && plugin !== 'hongbao:grab')) return false;
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      if (body.get('formhash') !== token) return false;
      if (plugin === 'hongbao:daily') {
        const held = gate;
        gate = undefined;
        record('daily-submit', { day: dailyDay, held: Boolean(held) });
        if (held) { held.arrived(); await held.wait; }
        const prior = daily.has(actor);
        daily.add(actor);
        answer({ ok: !prior, already: Number(prior), amount: 5, unit: '天使币' });
        return true;
      }
      const target = body.get('tid');
      if (target !== '71') return false;
      const dropped = Boolean(dropThread);
      dropThread = false;
      const recordKey = `${actor}/${target}`;
      const prior = claimed.has(recordKey);
      claimed.add(recordKey);
      record('thread-submit', { threadId: target, packetId: '701', dropped, prior });
      if (dropped) response.destroy();
      else answer({ ok: 1, uid: member, type: 'result', schema: 13, kind: 'handle', handlekey: 'hongbao_grab',
        values: { amount: '3', unit: '天使币', best: '0', already: String(Number(prior)) } });
      return true;
    },
  };
}
