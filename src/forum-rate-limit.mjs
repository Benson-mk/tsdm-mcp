const defaultDelayMs = 30_000;
function waitFromHeader(value) {
    if (value === null)
        return undefined;
    if (/^\d+$/.test(value)) {
        const seconds = Number(value);
        if (Number.isSafeInteger(seconds))
            return seconds * 1000;
        return undefined;
    }
    const time = Date.parse(value);
    if (Number.isFinite(time))
        return time - Date.now();
    return undefined;
}
function busyEnvelope(body) {
    if (body.length > 65_536 || !body.trimStart().startsWith('{'))
        return undefined;
    try {
        const value = JSON.parse(body);
        if (typeof value !== 'object' || value === null || !('ok' in value) || value.ok !== 0 ||
            !('error' in value) || value.error !== 'busy')
            return undefined;
        return { retryAfter: 'retry_after' in value ? value.retry_after : undefined };
    }
    catch {
        return undefined;
    }
}
export function createForumRateLimit() {
    let deadline = 0;
    return {
        remaining() {
            return Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
        },
        observe(response, body) {
            const busy = body !== undefined && busyEnvelope(body);
            if (response.status !== 429 && !busy)
                return;
            const headerWait = waitFromHeader(response.headers.get('retry-after'));
            const reported = typeof busy === 'object' && typeof busy.retryAfter === 'number' && Number.isSafeInteger(busy.retryAfter) && busy.retryAfter >= 0
                ? busy.retryAfter * 1000 : undefined;
            const delay = Math.max(1000, headerWait ?? reported ?? defaultDelayMs, reported ?? 0);
            deadline = Math.max(deadline, performance.now() + delay);
        },
    };
}
