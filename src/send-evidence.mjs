export const sendAnnotations = {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
};
const success = new Set(['published', 'moderation', 'accepted', 'edited']);
// The writer returns a reason for a stop or a receipt supported by its SDK result.
// Current forum reads never enter this path to settle an earlier send.
export async function withVerifiedSend(accountAccess, { account, target, signal }, send) {
    const result = await accountAccess.withVerifiedAccount(account, async (options, uid) => {
        let submissionPossible = false;
        const guarded = { ...options, transport: {
                async request(url, request) {
                    if (signal?.aborted)
                        throw new Error('Send was interrupted.');
                    if (new URL(url).searchParams.get('inajax') === '1') {
                        const headers = new Headers(request.headers);
                        headers.set('X-Requested-With', 'XMLHttpRequest');
                        request = { ...request, headers };
                    }
                    if (request.method === 'POST') {
                        if (submissionPossible)
                            throw new Error('A submission was already attempted.');
                        submissionPossible = true;
                    }
                    return options.transport.request(url, request);
                },
            } };
        let evidence;
        try {
            evidence = await send(guarded, uid);
        }
        catch {
            evidence = { reason: 'operation_failed' };
        }
        const receipt = submissionPossible
            ? evidence.receipt ?? { status: 'unknown' }
            : { status: 'not_submitted', reason: evidence.reason ?? 'no_submission' };
        const fields = { status: receipt.status, account, uid, ...target };
        return { data: { ...fields, ...receipt } };
    });
    if (!('status' in result))
        return result.data;
    const { status: reason, account: blockedAccount, ...guidance } = result;
    return { status: 'not_submitted', ...(blockedAccount !== undefined && { account: blockedAccount }),
        ...target, reason, ...guidance };
}
export function sendToolResult(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
        ...(!success.has(data.status) && { isError: true }) };
}
