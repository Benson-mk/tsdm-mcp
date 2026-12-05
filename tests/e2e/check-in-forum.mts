import { createHash, randomBytes } from 'node:crypto';

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ForumRoute } from './forum.mts';

type Member = 'A' | 'B';
type Outcome = 'held' | 'crash-before-completion' | 'dropped-after-attendance' | 'dropped-without-attendance';
type Plan = { outcome: Outcome; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; completed: PromiseWithResolvers<void> };

// Seed the persisted v0.1.0 payload while no caller is using this account's slot.
export function seedLegacyAttendance(effectDir: string, origin: string, uid: string, payload: string) {
  const key = createHash('sha256').update(`${origin}\0${uid}`).digest('hex');
  const db = new DatabaseSync(join(effectDir, `${key}.pending.sqlite`));
  try {
    db.prepare('INSERT INTO pending VALUES (1, ?)').run(payload);
  } finally {
    db.close();
  }
}

export function createCheckInFixture() {
  let dayStart = 1796342400;
  const memberships = new Set<string>();
  const forms = new Map<string | null, { day: number; formhash: string }>();
  const plans = new Map<string, Plan>();
  const recorded: { actor: Member; dayStart: number }[] = [];
  const closed = new Set<string>();
  const keyFor = (actor: Member) => `${actor}:${dayStart}`;

  return {
    nextDay() { dayStart += 86400; return dayStart; },
    setClosed(actor: Member) { closed.add(actor); },
    snapshot: () => structuredClone(recorded),
    plan(actor: Member, outcome: Outcome) {
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      plans.set(actor, { outcome, arrived, release, completed });
      return { arrived: arrived.promise, release: release.resolve, completed: completed.promise };
    },
    async handleRoute({ request, response, url, actor, session, uid, answer, record }: ForumRoute) {
      if (url.pathname !== '/plugin.php' || (actor !== 'A' && actor !== 'B')) return false;
      const query = url.searchParams;
      const key = keyFor(actor);
      const day = dayStart;
      const checked = memberships.has(key);
      if (request.method === 'GET' && query.get('id') === 'tsdmapp:api' && query.get('action') === 'checkin') {
        const formhash = randomBytes(4).toString('hex');
        forms.set(session, { day, formhash });
        const open = !closed.has(actor);
        record('attendance', { dayStart: day, checked, open });
        answer({ ok: 1, uid: Number(uid), installed: 1, checked_today: Number(checked), can_checkin: Number(!checked && open),
          formhash, day_start: day, time: day + 100, ...(checked && { last_time: day + 100 }),
          window: { enabled: 1, open_now: Number(open), start_hour: 0, end_hour: 24 } });
        return true;
      }
      if (request.method !== 'POST' || query.get('id') !== 'dsu_paulsign:sign' || query.get('operation') !== 'qiandao') return false;
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const form = forms.get(session);
      forms.delete(session);
      const choiceMatches = fields.get('qdxq') === 'kx' && fields.get('todaysay') === '';
      if (!choiceMatches || !form || form.day !== day || form.formhash !== fields.get('formhash')) {
        record('check-in-invalid', { dayStart: day });
        answer({}, 403);
        return true;
      }
      const planned = plans.get(actor);
      plans.delete(actor);
      const outcome = planned?.outcome ?? 'acknowledged';
      record('check-in-submit', { dayStart: day, outcome, choiceMatches });
      planned?.arrived.resolve();
      if (planned && (planned.outcome === 'held' || planned.outcome === 'crash-before-completion')) await planned.release.promise;
      const duplicate = memberships.has(key);
      if (!duplicate && outcome !== 'dropped-without-attendance') {
        memberships.add(key);
        recorded.push({ actor, dayStart: day });
      }
      if (outcome.startsWith('dropped') || outcome === 'crash-before-completion') response.destroy();
      else answer({ ok: 1, uid: Number(uid), type: 'result', schema: 13, kind: 'message',
        message: duplicate ? '今天已签到' : '签到成功' });
      planned?.completed.resolve();
      return true;
    },
  };
}
