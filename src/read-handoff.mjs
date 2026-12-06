import { randomUUID } from 'node:crypto';
import { z } from 'zod';
const ttlMs = 180_000;
const maxPending = 16;
const maxNoticePrefixBytes = 2 * 1024 * 1024;
const numeric = /^[1-9]\d*$/;
const discoveryNumeric = new Set(['fid', 'tid', 'ptid', 'pid', 'page', 'viewpid', 'authorid']);
const regularNotice = '/plugin.php';
const quietNotice = '/source/plugin/tsdmapp/poll.php';
// Only URLs of SDK-dispatched, eligible GETs can open in the browser. Do not copy arbitrary form or challenge links.
export function verificationAddress(address, origin) {
    const url = URL.parse(address);
    if (!url || url.protocol !== 'https:' || url.origin !== origin || url.username || url.password)
        return;
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length)
        return;
    const value = (key) => url.searchParams.get(key) ?? '';
    if (url.pathname === '/forum.php') {
        const mode = value('mod');
        const target = mode === 'forumdisplay' && numeric.test(value('fid')) || mode === 'viewthread' && numeric.test(value('tid')) ||
            mode === 'redirect' && value('goto') === 'findpost' && numeric.test(value('ptid')) && numeric.test(value('pid'));
        if (!target || url.hash && !/^#pid[1-9]\d*$/.test(url.hash))
            return;
        const allowed = keys.every(key => discoveryNumeric.has(key) ? numeric.test(value(key))
            : key === 'mod' || key === 'goto' && value(key) === 'findpost' || key === 'tsdmapp' && value(key) === 'json' ||
                key === 'nodoc' && value(key) === '1' || key === 'mobile' && ['2', 'no'].includes(value(key)));
        return allowed ? url : undefined;
    }
    if (url.pathname !== regularNotice && url.pathname !== quietNotice || url.hash || value('action') !== 'notify' ||
        (url.pathname === regularNotice ? value('id') !== 'tsdmapp:api' : url.searchParams.has('id')))
        return;
    const first = /^(0|[1-9]\d*)$/.test(value('since')) && !url.searchParams.has('before');
    const later = /^\d+_[1-9]\d*$/.test(value('before')) && !url.searchParams.has('since');
    return (first || later) && value('limit') === '200' && keys.every(key => ['id', 'action', 'since', 'before', 'limit'].includes(key))
        ? url : undefined;
}
const noticeSuccess = new Set(['exhausted', 'window-boundary', 'page-limit']);
const challenged = (read) => read.status === 'site-challenge' || read.stop === 'site-challenge';
const recovered = (read) => read.status === 'ok' && (read.stop === undefined || noticeSuccess.has(read.stop));
export function createReadHandoffs(server) {
    const pending = new Map();
    server.registerTool('finish_forum_read_handoff', {
        description: 'Finish one participating browser handoff for a previously challenged read. Use returned only after the same tab returns to the forum.',
        annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
        inputSchema: { handoffId: z.uuid(), outcome: z.enum(['returned', 'cancelled']) },
    }, async ({ handoffId, outcome }, { signal }) => {
        const entry = pending.get(handoffId);
        pending.delete(handoffId);
        const current = () => entry !== undefined && performance.now() < entry.expires && !signal.aborted;
        let data = { status: 'handoff_unavailable' };
        if (entry && performance.now() < entry.expires) {
            const blocked = (reason) => ({ ...entry.initial, recovery: { status: 'unresolved', reason, retried: false } });
            if (outcome === 'cancelled' || signal.aborted)
                data = blocked('cancelled');
            else {
                const result = await entry.resume(current, () => entry.retry(current));
                if (result.kind === 'blocked')
                    data = blocked(result.reason);
                else if (recovered(result.result))
                    data = { ...result.result, recovery: { status: 'recovered', retried: true } };
                else
                    data = { ...result.result, recovery: { status: 'unresolved',
                            reason: challenged(result.result) ? 'second_challenge' : 'read_unverified', retried: true } };
            }
        }
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
            ...(data.recovery?.status !== 'recovered' && { isError: true }) };
    });
    return async (enabled, options, capture, run) => {
        if (!enabled)
            return run(options);
        const resume = await capture();
        const dispatched = [];
        const noticePrefix = [];
        let noticePrefixBytes = 0;
        const initial = await run({ ...options, transport: {
                async request(url, request) {
                    if (request.method === 'GET')
                        dispatched.push(url);
                    const response = await options.transport.request(url, request);
                    const address = verificationAddress(url, options.origin);
                    if (address && (address.pathname === regularNotice || address.pathname === quietNotice) &&
                        response.status >= 200 && response.status < 300) {
                        noticePrefixBytes += response.bytes.byteLength;
                        if (noticePrefixBytes <= maxNoticePrefixBytes) {
                            // These are SDK input pages already received on this session. Keep no response headers.
                            const { body, url: actualURL, status, contentType, redirect } = response;
                            noticePrefix.push({ url, response: { body, url: actualURL, status, contentType, redirect,
                                    headers: {}, bytes: new Uint8Array() } });
                        }
                    }
                    return response;
                },
            } });
        const lastGet = dispatched.at(-1);
        if (!challenged(initial) || !lastGet)
            return initial;
        const target = verificationAddress(lastGet, options.origin);
        if (!target)
            return initial;
        const policy = target.pathname === quietNotice ? 'quiet-required' : target.pathname === regularNotice ? 'regular' : undefined;
        if (policy && noticePrefixBytes > maxNoticePrefixBytes)
            return initial;
        const remembered = noticePrefix.filter(page => URL.parse(page.url)?.pathname === target.pathname);
        const now = performance.now();
        for (const [id, entry] of pending)
            if (entry.expires <= now)
                pending.delete(id);
        const oldest = pending.keys().next().value;
        if (pending.size >= maxPending && oldest)
            pending.delete(oldest);
        const retry = (current) => {
            let next = 0;
            const freshNoticeRequests = new Set();
            const retryOptions = { ...options, transport: {
                    async request(url, request) {
                        const address = request.method === 'GET' && request.body === undefined ? verificationAddress(url, options.origin) : undefined;
                        const reject = () => { throw new Error('Unapproved recovery request'); };
                        if (!current() || !address)
                            return reject();
                        if (policy) {
                            if (address.pathname !== target.pathname || freshNoticeRequests.has(url))
                                return reject();
                            const page = remembered[next++];
                            if (page)
                                return page.url === url ? page.response : reject();
                            if (!freshNoticeRequests.size && url !== lastGet)
                                return reject();
                            freshNoticeRequests.add(url);
                        }
                        else if (url !== dispatched[next++])
                            return reject();
                        return options.transport.request(url, request);
                    },
                } };
            return run(retryOptions, policy);
        };
        const id = randomUUID();
        pending.set(id, { initial, expires: now + ttlMs, resume, retry });
        return { ...initial, handoff: { id, url: target.href, expiresInSeconds: ttlMs / 1000 } };
    };
}
