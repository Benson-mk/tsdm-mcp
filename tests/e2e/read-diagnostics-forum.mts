import type { ForumRoute } from './forum.mts';

export const privateFaultValue = 'fictional-read-diagnostics-private-value';
export const retryDate = 'Wed, 21 Oct 2037 07:28:00 GMT';
const redirectToNativeNotices = `/home.php?mod=space&do=notice&fixture=${privateFaultValue}`;
const faults = {
  challenge: { status: 503, headers: { 'CF-Mitigated': 'challenge', 'Retry-After': retryDate, 'CF-Ray': 'a503-LAX' } },
  refusal: { status: 403, headers: { 'Retry-After': '9', 'CF-Ray': 'a403-LAX' } },
  throttle: { status: 429, headers: { 'Retry-After': '12', 'CF-Ray': 'a429-LAX' } },
  'no-retry-time': { status: 429, headers: { 'CF-Ray': 'b429-LAX' } },
  ambiguous: { status: 403, headers: { 'CF-Mitigated': ['challenge', 'challenge'], 'CF-Ray': 'b403-LAX' } },
  malformed: { status: 403, headers: { 'CF-Mitigated': 'challenge', 'Retry-After': ['6', '7'], 'CF-Ray': 'wrong id' } },
  'refuse-after-redirect': { status: 403, headers: { 'CF-Ray': 'c403-LAX' } },
  'stop-redirect': { status: 302, headers: { Location: redirectToNativeNotices, 'CF-Ray': 'a302-LAX' } },
  'busy-notice': { status: 200, headers: { 'CF-Ray': 'a200-LAX', 'Retry-After': '15' }, busyAction: 'notify' },
  'wrong-busy-action': { status: 200, headers: { 'CF-Ray': 'a200-LAX', 'Retry-After': '15' }, busyAction: 'seen' },
} as const;

export type ReadFault = keyof typeof faults;
export type ReadSurface = 'board' | 'thread' | 'notices' | 'quiet-notices';

function surfaceOf(url: URL): ReadSurface | undefined {
  const query = url.searchParams;
  if (url.pathname === '/forum.php' && query.get('mod') === 'forumdisplay') return 'board';
  if (url.pathname === '/forum.php' && query.get('mod') === 'viewthread') return 'thread';
  if (query.get('action') !== 'notify') return;
  if (url.pathname === '/plugin.php' && query.get('id') === 'tsdmapp:api') return 'notices';
  if (url.pathname === '/source/plugin/tsdmapp/poll.php') return 'quiet-notices';
}

// Chain this route ahead of the ordinary fictional forum to fault one exact read.
export function createReadDiagnosticsFixture() {
  let next: { surface: ReadSurface; fault: ReadFault; continuation: boolean } | undefined;
  return {
    failNext(surface: ReadSurface, fault: ReadFault, { continuation = false } = {}) {
      next = { surface, fault, continuation };
    },
    handleRoute({ request, response, url, actor, uid, record, answer }: ForumRoute) {
      const surface = surfaceOf(url);
      if (!next || next.surface !== surface || request.method !== 'GET' || actor === 'guest' ||
          next.continuation !== url.searchParams.has('before')) return false;
      const { fault } = next;
      next = undefined;
      const definition = faults[fault];
      record('read-fault', { surface, fault, status: definition.status,
        ...(url.searchParams.has('before') && { before: url.searchParams.get('before') }) });
      for (const [name, value] of Object.entries(definition.headers)) {
        response.setHeader(name, typeof value === 'string' ? value : [...value]);
      }
      if ('busyAction' in definition) answer({ ok: 0, uid, error: 'busy', action: definition.busyAction }, definition.status);
      else answer(privateFaultValue, definition.status);
      return true;
    },
  };
}
