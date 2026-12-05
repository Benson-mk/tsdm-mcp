import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

type MarkFault = 'newer' | 'lost';
export type FixtureNotice = ReturnType<typeof notice>;

const notice = (id: string, dateline: number, text: string) => ({ id, dateline, text, new: 1, type: 'system', authorid: 0 });
export const initialNotices = {
  A: [notice('703', 1200, 'A newer notice.'), notice('702', 1100, 'A second notice.'), notice('701', 900, 'An older unread notice.')],
  B: [notice('801', 1150, 'B has an unread notice.')],
};
export const arrivedNotice = notice('704', 1305, 'A notice arrived during the cooldown.');
export const newerNotice = notice('705', 1315, 'A notice arrived during acknowledgement.');
export const finalNotice = notice('706', 1325, 'A notice arrived after the clear.');
const cursorFor = ({ id, dateline }: FixtureNotice) => `${dateline}_${id}`;
const privateToken = () => randomBytes(16).toString('hex');

export function createNoticeFixture() {
  const unread = structuredClone(initialNotices);
  const firstPages = new Map<string | null, { formhash: string; time: number }>();
  const privateValues: string[] = [];
  let time = 1300;
  let limitContinuation = false;
  let markFault: MarkFault | undefined;

  function arrive(actor: keyof typeof initialNotices, row: FixtureNotice) {
    unread[actor].unshift(row);
    time = Math.max(time, row.dateline + 5);
  }

  async function handleRoute({ request, response, url, actor, uid, session, record, answer }: ForumRoute) {
    const query = url.searchParams;
    const rows = actor === 'A' || actor === 'B' ? unread[actor] : undefined;
    if (url.pathname === '/home.php' && query.get('do') === 'notice' && rows) {
      record('native-notices-open', { effect: 'marked-read' });
      rows.length = 0;
      answer('<html>Opened native notices</html>');
      return true;
    }
    if (url.pathname !== '/plugin.php' || query.get('id') !== 'tsdmapp:api') return false;
    const action = query.get('action');
    if (action !== 'notify' && action !== 'seen') return false;
    if (!rows) {
      record('unauthenticated-notices');
      answer({ ok: 0 }, 401);
      return true;
    }

    if (action === 'notify' && request.method === 'GET') {
      const cursor = query.get('before');
      const since = query.get('since');
      const start = cursor === null ? 0 : rows.findIndex((row) => cursorFor(row) === cursor) + 1;
      const position = cursor === null ? { since: Number(since) } : { before: cursor };
      if (query.get('limit') !== '200' || (cursor === null ? since === null : !start || since !== null)) {
        record('invalid-notice-poll');
        answer({ ok: 0 }, 400);
        return true;
      }
      if (cursor && limitContinuation) {
        limitContinuation = false;
        record('notify', { ...position, outcome: 'rate-limited' });
        response.setHeader('Retry-After', '1');
        answer({ ok: 0, error: 'busy', retry_after: 1 }, 429);
        return true;
      }
      const notices = rows.slice(start, start + 2);
      const hasMore = start + notices.length < rows.length;
      const formhash = privateToken();
      privateValues.push(formhash);
      if (cursor === null) firstPages.set(session, { formhash, time });
      record('notify', { ...position, ids: notices.map(({ id }) => id) });
      answer({ ok: 1, uid, time, formhash, notices, has_more: Number(hasMore),
        next: hasMore && notices.length ? cursorFor(notices[notices.length - 1]) : '', counts: { notice: rows.length } });
      return true;
    }

    if (action === 'seen' && request.method === 'POST') {
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const proof = firstPages.get(session);
      const noticeOnly = fields.size === 2 && fields.has('notice') && fields.has('formhash');
      const matchesFirstPage = Boolean(proof && fields.get('formhash') === proof.formhash && fields.get('notice') === String(proof.time));
      firstPages.delete(session);
      if (!noticeOnly || !matchesFirstPage) {
        record('seen', { noticeOnly, matchesFirstPage, effect: 'refused' });
        answer({ ok: 0 }, 403);
        return true;
      }
      const fault = markFault;
      markFault = undefined;
      if (fault === 'newer') {
        if (actor !== 'A' && actor !== 'B') throw new Error('Expected an acting account');
        arrive(actor, newerNotice);
        record('seen', { noticeOnly, matchesFirstPage, effect: 'newer-unread' });
        answer({ ok: 1, uid, notice: 0, newer: 1 });
        return true;
      }
      rows.length = 0;
      record('seen', { noticeOnly, matchesFirstPage, effect: fault === 'lost' ? 'cleared-response-lost' : 'cleared' });
      if (fault === 'lost') response.destroy();
      else answer({ ok: 1, uid, notice: 1, newer: 0 });
      return true;
    }

    record('invalid-notice-request');
    answer({ ok: 0 }, 405);
    return true;
  }

  return {
    handleRoute, arrive, privateValues,
    limitNextContinuation() { limitContinuation = true; },
    setMarkFault(fault: MarkFault) { markFault = fault; },
    snapshot() { return Object.fromEntries(Object.entries(unread).map(([actor, rows]) => [actor, rows.map(({ id }) => id)])); },
  };
}
