import { createActivityClient } from 'tsdm-sdk';
import { z } from 'zod';
import { sendAnnotations } from './send-evidence.mjs';
import { createSpecialWorkflow, specialAuthorization, specialCreationResult, specialResult } from './special-review.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const account = z.string().optional().describe('Select an account returned by list_approved_accounts.');
const board = { account, boardId: id };
const label = z.string().refine((value) => !/[\r\n\0]/.test(value)).transform((value) => value.trim()).pipe(z.string().min(1));
const draft = z.strictObject({ ...board, subject: z.string().min(1), message: z.string().min(1), categoryId: id.optional(),
    choices: z.array(label).min(2), maxChoices: z.int().positive().optional(), expiresAfterDays: z.int().nonnegative().optional(),
    resultsAfterVote: z.boolean().optional(), publicVotes: z.boolean().optional() });
const vote = z.strictObject({ ...board, threadId: id, choiceIds: z.array(id).min(1) });
const pollView = z.looseObject({ special: z.looseObject({ type: z.literal('poll') }) });
const readOnly = { readOnlyHint: true, openWorldHint: true };
const control = z.object({ name: z.string(), type: z.string().optional(), value: z.union([z.string(), z.number()]).optional(),
    checked: z.unknown().optional(), disabled: z.unknown().optional(), readonly: z.unknown().optional() });
const pollEditor = z.looseObject({ poll: z.looseObject({ max_options: z.int().min(2), inputs: z.array(control) }) });
const enabled = (value) => value === true || value === 1;
const cost = z.object({ amount: z.int().nonnegative(), currency: z.string().min(1).max(40) });
const editorPrice = z.object({ input: control.nullish() });
function readJson(body) {
    try {
        return body === undefined ? undefined : JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
function disclosedCost(...blocks) {
    for (const data of blocks) {
        for (const [key, value] of Object.entries(data)) {
            if (value == null || !/^(?:cost|credit_cost|price|charge|fee|tax)$/i.test(key))
                continue;
            if (key === 'price') {
                const price = editorPrice.safeParse(value);
                const input = price.success ? price.data.input : undefined;
                if (price.success && Object.hasOwn(value, 'input') && (!input || enabled(input.disabled) ||
                    input.value === undefined || input.value === '' || input.value === 0 || input.value === '0'))
                    continue;
            }
            const disclosed = cost.safeParse(value);
            if (disclosed.success && disclosed.data.amount === 0)
                continue;
            return { charge: disclosed.success ? disclosed.data : null };
        }
    }
}
function publication(input) {
    return async ({ client, reads }) => {
        const { boardId, subject, message, categoryId, ...settings } = input;
        const opened = await client.openSpecialThread(boardId, 'poll');
        if (opened.kind === 'browser-handoff')
            return { status: 'stop', result: { status: opened.kind, destination: opened.destination } };
        if (opened.kind !== 'post-form')
            return { status: 'stop', result: { status: opened.kind } };
        const offeredBy = reads.findLast(({ url }) => {
            const query = new URL(url).searchParams;
            return query.get('mod') === 'post' && query.get('action') === 'newthread' && query.get('fid') === boardId && query.get('special') === '1';
        });
        if (!offeredBy)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const parsed = pollEditor.safeParse(readJson(offeredBy.body));
        if (!parsed.success)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const { poll } = parsed.data;
        const charge = disclosedCost(parsed.data, poll);
        if (charge || opened.form.verification.length) {
            const destination = new URL(offeredBy.url);
            for (const key of ['tsdmapp', 'nodoc', 'tsdmv'])
                destination.searchParams.delete(key);
            return { status: 'stop', result: { status: 'browser-handoff', destination: destination.href,
                    ...(charge && { cost: charge.charge }), ...(opened.form.verification.length > 0 && { verification: opened.form.verification }) } };
        }
        const controls = new Map(poll.inputs.map((item) => [item.name, item]));
        const editable = (name) => {
            const item = controls.get(name);
            return !!item && !enabled(item.disabled) && !enabled(item.readonly);
        };
        const supplied = (name) => {
            const item = controls.get(name);
            if (!item || enabled(item.disabled))
                return undefined;
            if (item.type === 'checkbox' || item.type === 'radio')
                return enabled(item.checked) ? item.value ?? 'on' : undefined;
            return item.value;
        };
        const fallbackLimit = Number(supplied('maxchoices') ?? 1);
        const expiry = supplied('expiration');
        const defaultExpiry = expiry === undefined || expiry === '' ? null : Number(expiry);
        if (!Number.isSafeInteger(fallbackLimit) || fallbackLimit < 1 ||
            (defaultExpiry !== null && (!Number.isSafeInteger(defaultExpiry) || defaultExpiry < 0))) {
            return { status: 'stop', result: { status: 'invalid-response' } };
        }
        const terms = { minOptions: 2, maxOptions: poll.max_options, defaultMaxChoices: fallbackLimit,
            defaultExpiresAfterDays: defaultExpiry,
            defaultResultsAfterVote: supplied('visibilitypoll') !== undefined, defaultPublicVotes: supplied('overt') !== undefined,
            offered: { maxChoices: editable('maxchoices'), expiresAfterDays: editable('expiration'),
                resultsAfterVote: editable('visibilitypoll'), publicVotes: editable('overt') }, cost: null };
        const selection = { choices: settings.choices, maxChoices: settings.maxChoices ?? terms.defaultMaxChoices,
            expiresAfterDays: settings.expiresAfterDays ?? terms.defaultExpiresAfterDays,
            resultsAfterVote: settings.resultsAfterVote ?? terms.defaultResultsAfterVote,
            publicVotes: settings.publicVotes ?? terms.defaultPublicVotes };
        return { status: 'ready', terms, preview: { selection },
            submit: async () => specialCreationResult(await client.createSpecialThread(opened.form, { subject, message, categoryId,
                settings: { ...settings, kind: 'poll' } })) };
    };
}
function voting(input) {
    return async ({ client, reads }) => {
        const { boardId, threadId, choiceIds } = input;
        const offered = await client.prepareSpecialAction({ boardId, threadId, operation: 'poll-vote' });
        if (offered.kind === 'browser-handoff')
            return { status: 'stop', result: { status: offered.kind, destination: offered.destination } };
        if (offered.kind !== 'action-form')
            return { status: 'stop', result: { status: offered.kind } };
        const { form } = offered;
        const served = reads.findLast(({ url }) => {
            const query = new URL(url).searchParams;
            return query.get('mod') === 'viewthread' && query.get('tid') === threadId;
        });
        if (!served)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const view = pollView.safeParse(readJson(served.body));
        if (!view.success)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const charge = disclosedCost(view.data, view.data.special);
        if (charge) {
            return { status: 'stop', result: { status: 'browser-handoff', cost: charge.charge,
                    destination: new URL(`/forum.php?mod=viewthread&tid=${threadId}`, served.url).href } };
        }
        const { method, choices, maxChoices } = form;
        return { status: 'ready', terms: { method, choices, maxChoices, cost: null }, preview: { selection: { choiceIds } },
            async submit() {
                const result = await client.submitSpecialAction(form, { choices: choiceIds });
                if (result.kind === 'uncertain')
                    return { status: 'unknown', nextStep: 'read_current_poll' };
                return { status: result.kind };
            } };
    };
}
export function registerPollTools(server, access, config) {
    const run = createSpecialWorkflow(access, config);
    server.registerTool('review_poll_thread', {
        description: 'Review exact poll options, limits, and voter visibility for the selected board and account.',
        annotations: readOnly, inputSchema: draft,
    }, async ({ account, ...input }, request) => specialResult(await run({ account, target: { boardId: input.boardId },
        operation: 'poll-publish', input, request }, publication(input))));
    server.registerTool('publish_poll_thread', {
        description: 'Publish one reviewed poll after explicit authorization of its exact draft and settings.',
        annotations: sendAnnotations, inputSchema: draft.extend(specialAuthorization),
    }, async ({ account, confirmation, confirm, ...input }, request) => specialResult(confirm && confirmation
        ? await run({ account, target: { boardId: input.boardId }, operation: 'poll-publish', input, confirmation, request }, publication(input))
        : { status: 'confirmation_required' }));
    server.registerTool('review_poll_vote', {
        description: 'Review offered IDs, choice labels and vote limits for the exact poll.',
        annotations: readOnly, inputSchema: vote,
    }, async ({ account, ...input }, request) => specialResult(await run({ account, target: { boardId: input.boardId, threadId: input.threadId },
        operation: 'poll-vote', input, request }, voting(input))));
    server.registerTool('vote_in_poll', {
        description: 'Record one vote on the exact poll after explicit authorization of its selected option IDs.',
        annotations: sendAnnotations, inputSchema: vote.extend(specialAuthorization),
    }, async ({ account, confirm, confirmation, ...input }, request) => specialResult(confirm && confirmation
        ? await run({ account, target: { boardId: input.boardId, threadId: input.threadId }, operation: 'poll-vote', input, confirmation, request }, voting(input))
        : { status: 'confirmation_required' }));
    server.registerTool('read_poll_voters', {
        description: 'Read one page of visible voters on the exact poll and option. Preserve the forum’s privacy decision.',
        annotations: readOnly,
        inputSchema: { account, threadId: id, optionId: id.optional(), page: z.int().positive().optional() },
    }, async ({ account, threadId, optionId, page }, { signal }) => specialResult(await access.withVerifiedAccount(account, async (options, uid) => {
        const client = createActivityClient({ ...options, transport: {
                request(url, request) {
                    if (signal.aborted || request.effect || request.method !== 'GET')
                        throw new Error('Voter reads cannot dispatch an effect.');
                    const headers = new Headers();
                    if (new URL(url).searchParams.get('inajax') === '1')
                        headers.set('X-Requested-With', 'XMLHttpRequest');
                    return options.transport.request(url, { ...request, headers });
                },
            } });
        const result = await client.readActivity({ view: 'voters', threadId, optionId, page });
        const target = { account, uid, threadId };
        if (result.kind === 'refused' && result.code === 'thread_poll_nopermission')
            return { status: 'withheld', ...target };
        if (result.kind !== 'voters')
            return { status: result.kind, ...target };
        if (result.viewerId !== uid || result.target.threadId !== threadId || (optionId && result.optionId !== optionId) ||
            (page !== undefined && result.page !== undefined && result.page !== page))
            return { status: 'invalid-response', ...target };
        const { rows, options: choices, optionId: selected, page: servedPage, pages, count, hasNext } = result;
        return { status: 'ok', ...target, rows, ...(selected !== undefined && { optionId: selected }), ...(choices && { options: choices }),
            ...(servedPage !== undefined && { page: servedPage }), ...(pages !== undefined && { pages }),
            ...(count !== undefined && { count }), ...(hasNext !== undefined && { hasNext }) };
    })));
}
