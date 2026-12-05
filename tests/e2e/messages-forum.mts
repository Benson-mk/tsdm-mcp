import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

type Message = { id: string; senderId: string; text: string; time: number };
export type Conversation = { id: string; unread: boolean; messages: [Message, ...Message[]] };
export type StoredMessage = { actor: string; peer: string; id: string };

const token = () => randomBytes(16).toString('hex');
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const peers: Partial<Record<string, string>> = { '301': 'Fictional peer 301', '302': 'Fictional peer 302' };
const ajax = (html: string) => `<?xml version="1.0"?><root><![CDATA[${html}]]></root>`;
const at = 1700000100;

export function createMessageFixture(privacyMarker = `Fictional PM ${token()}`) {
  const drafts = { accepted: `Fictional PM ${token()} & one`, lost: `${privacyMarker} + two` };
  const seed = (id: string, senderId: string): Message => ({ id, senderId, text: `Fictional PM ${token()}`, time: at });
  const threads: { A: Record<'301' | '302', Conversation>; B: Record<'301', Conversation> } = {
    A: { '301': { id: '901', unread: true, messages: [seed('1001', '301')] },
      '302': { id: '902', unread: true, messages: [seed('1002', '302')] } },
    B: { '301': { id: '903', unread: true, messages: [seed('1003', '301')] } },
  };
  const privateValues = [...Object.values(drafts), ...Object.values(threads).flatMap((items) =>
    Object.values(items).flatMap(({ messages }) => messages.map(({ text }) => text)))];
  const forms = new Map<string | null, { peer: string; formhash: string }>();
  const sent: StoredMessage[] = [];
  let refuseNext = false;
  let loseNext = false;

  async function handleRoute({ request, response, url, actor, uid, session, record, answer }: ForumRoute) {
    const query = url.searchParams;
    const conversations =
      actor === 'A' || actor === 'B' ? threads[actor] : undefined;
    if (!conversations) return false;
    if (url.pathname === '/plugin.php' && query.get('id') === 'tsdmapp:api' && query.get('action') === 'pmlist') {
      record('pm-list');
      answer({ ok: 1, uid, closed: 0, pms: Object.entries(conversations).map(([peerId, thread]) => {
        const latest = thread.messages[thread.messages.length - 1];
        return { type: 1, plid: thread.id, touid: peerId, tousername: peers[peerId], lastauthorid: latest.senderId,
          lastdateline: latest.time, new: Number(thread.unread), lastsummary_html: escape(latest.text) };
      }) });
      return true;
    }
    if (url.pathname !== '/home.php') return false;
    const peer = query.get('touid');
    const peerConversations: Partial<Record<string, Conversation>> = conversations;
    const thread = peer === null ? undefined : peerConversations[peer];
    if (query.get('mod') === 'space' && query.get('do') === 'pm') {
      if (query.get('subop') !== 'view') {
        record('native-pm-list');
        for (const item of Object.values(conversations)) item.unread = false;
        answer('<html>Private list</html>');
        return true;
      }
      if (peer === null || !thread || request.method !== 'GET') return false;
      const markedRead = thread.unread;
      thread.unread = false;
      record('pm-open', { peer, markedRead });
      answer({ ok: 1, uid, type: 'pm', schema: 11, pmtype: 1, touid: peer, tousername: peers[peer],
        count: thread.messages.length, page: 1, pages: 1, has_next: 0,
        messages: thread.messages.map(({ id, senderId, text, time }) => ({ pmid: id, fromuid: senderId,
          from: peers[senderId] ?? `Fictional account ${actor}`, dateline: time, message_html: escape(text) })) });
      return true;
    }
    if (query.get('mod') !== 'spacecp' || query.get('ac') !== 'pm' || peer === null || !thread) return false;
    if (query.get('op') === 'showmsg' && request.method === 'GET') {
      if (refuseNext) {
        refuseNext = false;
        record('pm-dialog', { peer, outcome: 'refused' });
        answer({ ok: 0 }, 403);
        return true;
      }
      const formhash = token();
      forms.set(session, { peer, formhash });
      privateValues.push(formhash);
      const markedRead = thread.unread;
      thread.unread = false;
      record('pm-dialog', { peer, markedRead });
      answer(ajax(`<ul id="msglist"></ul><form id="pmform_${peer}" method="post" action="home.php?mod=spacecp&amp;ac=pm&amp;op=send&amp;touid=${peer}">
<input type="hidden" name="pmsubmit" value="true"><input type="hidden" name="touid" value="${peer}"><input type="hidden" name="formhash" value="${formhash}">
<input type="hidden" name="handlekey" value="showmsg_${peer}"><textarea name="message"></textarea><input type="hidden" name="messageappend" value=""></form>`));
      return true;
    }
    if (query.get('op') === 'send' && request.method === 'POST') {
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const proof = forms.get(session);
      forms.delete(session);
      const lost = loseNext;
      loseNext = false;
      const draft = lost ? drafts.lost : drafts.accepted;
      const draftMatches = fields.get('message') === draft;
      if (!proof || proof.peer !== peer || fields.get('touid') !== peer || fields.get('formhash') !== proof.formhash || !draftMatches) {
        record('pm-send', { peer, draftMatches, outcome: 'invalid' });
        answer({ ok: 0 }, 403);
        return true;
      }
      const id = String(2001 + sent.length);
      thread.messages.push({ id, senderId: uid, text: draft, time: at + sent.length + 1 });
      sent.push({ actor, peer, id });
      record('pm-send', { peer, draftMatches, outcome: lost ? 'stored-response-lost' : 'acknowledged', id });
      if (lost) response.destroy();
      else answer({ ok: 1, uid, type: 'result', schema: 13, kind: 'handle', handlekey: `showmsg_${peer}`,
        message_key: 'do_success', values: { pmid: id } });
      return true;
    }
    return false;
  }

  return {
    handleRoute, drafts, threads, privateValues,
    refuseNextDialog() { refuseNext = true; },
    loseNextResponse() { loseNext = true; },
    snapshot() {
      const unread = Object.fromEntries(Object.entries(threads).map(([actor, items]) => [actor,
        Object.entries(items).filter(([, thread]) => thread.unread).map(([peer]) => peer)]));
      return { unread, stored: [...sent] };
    },
  };
}
