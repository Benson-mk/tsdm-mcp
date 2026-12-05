import { randomBytes } from 'node:crypto';

export function createCheckInFixture() {
  let dayStart = 1796342400;
  const memberships = new Map();
  const forms = new Map();
  const plans = new Map();
  const recorded = [];
  const closed = new Set();
  const keyFor = (actor) => `${actor}:${dayStart}`;

  return {
    nextDay() { dayStart += 86400; return dayStart; },
    setClosed(actor) { closed.add(actor); },
    snapshot: () => structuredClone(recorded),
    plan(actor, outcome) {
      const arrived = Promise.withResolvers();
      const release = Promise.withResolvers();
      const completed = Promise.withResolvers();
      plans.set(actor, { outcome, arrived, release, completed });
      return { arrived: arrived.promise, release: release.resolve, completed: completed.promise };
    },
    async handleRoute({ request, response, url, actor, session, uid, answer, record }) {
      if (url.pathname !== '/plugin.php' || actor === 'guest') return false;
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
      if (outcome === 'held' || outcome === 'crash-before-completion') await planned.release.promise;
      const duplicate = memberships.has(key);
      if (!duplicate && outcome !== 'dropped-without-attendance') {
        memberships.set(key, true);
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
