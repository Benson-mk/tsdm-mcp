import { z } from 'zod';
import { accountInput, readOnly } from './contacts-tools.mjs';
import { sendAnnotations } from './send-evidence.mjs';
import { createSpecialWorkflow, specialAuthorization, specialCreationResult, specialResult } from './special-review.mjs';
const id = z.string().regex(/^[1-9]\d*$/);
const wireId = z.union([id, z.int().positive()]).transform(String);
const text = z.string().trim().min(1);
const amount = z.int().nonnegative();
const wireAmount = z.union([amount, z.string().regex(/^\d+$/).transform(Number).pipe(amount)]);
const draft = z.strictObject({ account: accountInput, boardId: id, subject: z.string().min(1), message: z.string().min(1), categoryId: id.optional(),
    settings: z.strictObject({ startsAt: text, endsAt: text.optional(), place: text, category: text, city: text.optional(), capacity: amount.optional(),
        gender: text.optional(), cost: amount.optional(), credit: amount.optional(), expiresAt: text.optional(),
        requiredProfileFields: z.array(text).optional(), extraFields: z.array(text).optional() }) });
const exactActivity = { boardId: id, threadId: id };
const application = z.strictObject({ account: accountInput, ...exactActivity,
    fields: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional()
        .describe('Answers to the served fields. Use an array for a checkbox. Values are private to the submission.') });
const actionView = z.looseObject({ fields: z.record(z.string(), z.unknown()),
    inputs: z.array(z.object({ disabled: z.unknown().optional(), readonly: z.unknown().optional() })) });
const chargeSchema = z.object({ amount, currency: text.max(40) });
const field = z.object({ name: z.string(), type: z.string().optional(), value: z.union([z.string(), z.number()]).optional(),
    checked: z.unknown().optional(), disabled: z.unknown().optional(), readonly: z.unknown().optional(),
    choices: z.array(z.object({ value: z.union([z.string(), z.number()]), label: z.string().optional() })).optional() });
const editorView = z.looseObject({ activity: z.looseObject({ inputs: z.array(field), extnum: amount.optional() }) });
const activityBlock = z.looseObject({ type: z.literal('activity') });
const threadView = z.looseObject({ ok: z.literal(1), type: z.literal('thread'), schema: z.int().min(3), uid: wireId,
    thread: z.object({ tid: wireId, fid: wireId, special: z.union([z.literal(4), z.literal('4')]), subject: z.string() }),
    posts: z.array(z.object({ pid: wireId, first: z.unknown().optional() })), special: activityBlock });
const eventControls = new Set(['starttimefrom[0]', 'starttimefrom[1]', 'starttimeto', 'activitytime', 'activityplace', 'activitycity',
    'activityclass', 'activitynumber', 'gender', 'userfield[]', 'activitycredit', 'cost', 'activityexpiration', 'extfield']);
const enabled = (value) => value === true || value === 1 || value === '1';
const flag = (value) => enabled(value) ? true : (value === false || value === 0 || value === '0') ? false : null;
function readJson(body) {
    try {
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
function disclosedCharge(block, skip = []) {
    for (const [name, value] of Object.entries(block)) {
        if (value == null || value === '' || skip.includes(name) || !/^(?:cost|credit_cost|price|charge|fee|tax)$/i.test(name))
            continue;
        const parsed = chargeSchema.safeParse(value);
        if ((parsed.success && parsed.data.amount === 0) || wireAmount.safeParse(value).data === 0)
            continue;
        return { charge: parsed.success ? parsed.data : null };
    }
}
function nativeEditor(origin, boardId) {
    return new URL(`/forum.php?mod=post&action=newthread&fid=${boardId}&special=4`, origin).href;
}
function activityURL(origin, threadId) {
    return new URL(`/forum.php?mod=viewthread&tid=${threadId}`, origin);
}
function publication(input) {
    return async ({ client, reads }) => {
        const { boardId, subject, message, categoryId, settings } = input;
        const opened = await client.openSpecialThread(boardId, 'activity');
        if (opened.kind === 'browser-handoff')
            return { status: 'stop', result: { status: opened.kind, destination: opened.destination } };
        if (opened.kind !== 'post-form')
            return { status: 'stop', result: { status: opened.kind } };
        const served = reads.findLast(({ url }) => {
            const address = new URL(url);
            const query = address.searchParams;
            return address.pathname === '/forum.php' && query.get('mod') === 'post' && query.get('action') === 'newthread' &&
                query.get('fid') === boardId && query.get('special') === '4';
        });
        const parsed = editorView.safeParse(served && readJson(served.body));
        if (!served || !parsed.success)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const block = parsed.data.activity;
        const ordinaryPrice = z.object({ input: field.extend({ name: z.literal('price') }) }).safeParse(parsed.data.price).success &&
            !chargeSchema.safeParse(parsed.data.price).success;
        const charge = disclosedCharge(parsed.data, ordinaryPrice ? ['price'] : []) ?? disclosedCharge(block);
        if (charge || opened.form.verification.length) {
            return { status: 'stop', result: { status: 'browser-handoff', destination: nativeEditor(served.url, boardId),
                    ...charge, ...(opened.form.verification.length > 0 && { verification: opened.form.verification }) } };
        }
        const readOnlyProfileChoiceChanged = block.inputs.some(({ name, value, checked, disabled, readonly }) => name === 'userfield[]' && !enabled(disabled) && enabled(readonly) && settings.requiredProfileFields !== undefined &&
            settings.requiredProfileFields.includes(String(value ?? '')) !== enabled(checked));
        if (readOnlyProfileChoiceChanged)
            return { status: 'stop', result: { status: 'invalid-input' } };
        const controls = block.inputs.filter(({ name }) => eventControls.has(name)).map((item) => ({
            name: item.name, type: item.type ?? 'text', default: item.value ?? '', editable: !enabled(item.disabled) && !enabled(item.readonly),
            ...(item.checked !== undefined && { checked: enabled(item.checked) }), ...(item.choices && { choices: item.choices }),
        }));
        return { status: 'ready', terms: { controls, maxExtraFields: block.extnum ?? null, charge: null }, preview: { selection: settings },
            async submit() {
                const result = await client.createSpecialThread(opened.form, { subject, message, categoryId,
                    settings: { ...settings, kind: 'activity' } });
                if (result.kind === 'uncertain')
                    return { status: 'unknown', nextStep: 'read_forum_board' };
                return specialCreationResult(result);
            } };
    };
}
const detailsSchema = z.object({ class: z.string().optional(), place: z.string().optional(), city: z.string().optional(),
    number: wireAmount.optional(), starttimefrom: z.union([z.string(), amount]).optional(), starttimeto: z.union([z.string(), amount]).optional(),
    expiration: z.union([z.string(), amount]).optional(), gender: z.union([z.string(), amount]).transform(String).optional(),
    cost: wireAmount.optional(), credit: wireAmount.optional(), activitycredit: wireAmount.optional(),
    userfield: z.array(z.string()).optional(), extfield: z.array(z.string()).optional() });
function eventDetails(special) {
    const parsed = detailsSchema.safeParse(special);
    if (!parsed.success)
        return;
    const { class: category, place, city, number: capacity, starttimefrom: startsAt, starttimeto: endsAt, expiration: expiresAt, gender, cost, credit, activitycredit, userfield: requiredProfileFields, extfield: extraFields } = parsed.data;
    return Object.fromEntries(Object.entries({ category, place, city, capacity, startsAt, endsAt, expiresAt,
        gender, cost, credit: credit ?? activitycredit, requiredProfileFields, extraFields }).filter(([, value]) => value !== undefined));
}
function participation(operation, input) {
    return async ({ client, reads }) => {
        const { boardId, threadId, fields = {} } = input;
        const opened = await client.prepareSpecialAction({ boardId, threadId, operation });
        if (opened.kind === 'browser-handoff')
            return { status: 'stop', result: { status: opened.kind, destination: opened.destination } };
        if (opened.kind !== 'action-form')
            return { status: 'stop', result: { status: opened.kind } };
        const { form } = opened;
        const served = reads.findLast(({ url }) => {
            const address = new URL(url);
            return address.pathname === '/forum.php' && address.searchParams.get('mod') === 'viewthread' && address.searchParams.get('tid') === threadId;
        });
        const view = threadView.safeParse(served && readJson(served.body));
        if (!served || !view.success || form.method !== 'POST' || !form.inputs) {
            return { status: 'stop', result: { status: 'invalid-response' } };
        }
        const { special } = view.data;
        const cancelling = operation === 'activity-cancel';
        const applied = flag(special.applied);
        if (cancelling ? applied !== true : applied === true)
            return { status: 'stop', result: { status: 'refused' } };
        const opening = view.data.posts.filter(({ first }) => enabled(first));
        const action = actionView.safeParse(cancelling ? special.cancel : special.apply);
        if (opening.length !== 1 || !action.success)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const ordinaryCost = wireAmount.safeParse(special.cost).success;
        const charge = disclosedCharge(view.data) ?? disclosedCharge(special, ordinaryCost ? ['cost'] : []) ?? disclosedCharge(action.data);
        const expectedFixedFields = cancelling ? ['activitycancel'] : ['handlekey', 'activitysubmit'];
        if (charge || action.data.inputs.some(({ disabled, readonly }) => enabled(disabled) || enabled(readonly)) ||
            Object.keys(action.data.fields).some((key) => !expectedFixedFields.includes(key))) {
            return { status: 'stop', result: { status: 'browser-handoff', destination: activityURL(served.url, threadId).href, ...charge } };
        }
        const activity = eventDetails(special);
        if (!activity)
            return { status: 'stop', result: { status: 'invalid-response' } };
        const price = { participantCost: activity.cost ?? null, participantCredit: activity.credit ?? null };
        if (typeof price.participantCredit === 'number' && price.participantCredit > 0) {
            return { status: 'stop', result: { status: 'browser-handoff', destination: activityURL(served.url, threadId).href, terms: price } };
        }
        const controls = form.inputs.map(({ name, label, type, choices, required }) => ({ name, label, type, choices, required }));
        const terms = { method: form.method, openingPostId: opening[0].pid, controls, activity, ...price, charge: null };
        const suppliedFields = Object.keys(fields);
        if (suppliedFields.some((name) => !controls.some((control) => control.name === name))) {
            return { status: 'stop', result: { status: 'invalid-input' } };
        }
        if (controls.some(({ name, type, required }) => (required || type === 'select' || type === 'radio') && !Object.hasOwn(fields, name))) {
            return { status: 'stop', result: { status: 'input_required', terms } };
        }
        // Send only deliberate answers. This also overrides optional personal text prefilled by the forum.
        const answers = Object.fromEntries(controls.map(({ name, type }) => [name, Object.hasOwn(fields, name) ? fields[name] : type === 'checkbox' ? [] : '']));
        return { status: 'ready', terms, async submit() {
                const result = await client.submitSpecialAction(form, { fields: answers });
                if (result.kind === 'uncertain')
                    return { status: 'unknown', nextStep: 'read_forum_activity' };
                if (result.kind === 'activity-applied')
                    return { status: result.kind, attendanceApproval: 'not_established' };
                // Forum acknowledgement text can echo answers. Return its classified status only.
                return { status: result.kind };
            } };
    };
}
export function registerActivityTools(server, access, config) {
    const run = createSpecialWorkflow(access, config);
    server.registerTool('review_activity_thread', {
        description: 'Review the served activity controls and the proposed date, place, category and participation settings before publishing.',
        annotations: readOnly, inputSchema: draft,
    }, async ({ account, ...input }, request) => specialResult(await run({ account, target: { boardId: input.boardId },
        operation: 'activity-publish', input, request }, publication(input))));
    server.registerTool('publish_activity_thread', {
        description: 'Publish an activity once after deliberate authorization of the exact reviewed draft and controls.',
        annotations: sendAnnotations, inputSchema: draft.extend(specialAuthorization),
    }, async ({ account, confirmation, confirm, ...input }, request) => specialResult(confirm && confirmation
        ? await run({ account, target: { boardId: input.boardId }, operation: 'activity-publish', input, confirmation, request }, publication(input))
        : { status: 'confirmation_required' }));
    for (const [operation, reviewTool, submitTool, description] of [
        ['activity-apply', 'review_activity_application', 'apply_for_activity', 'the application for the exact activity'],
        ['activity-cancel', 'review_activity_cancellation', 'cancel_activity_application', 'the exact activity application cancellation'],
    ]) {
        const reviewParticipation = ({ account, boardId, threadId, fields = {} }, request, confirmation) => {
            const input = { boardId, threadId, fields: Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))) };
            return run({ account, target: { boardId, threadId }, operation, input, confirmation, request }, participation(operation, input));
        };
        server.registerTool(reviewTool, {
            description: `Review the served questions, choices and costs for ${description}.`, annotations: readOnly, inputSchema: application,
        }, async (input, request) => specialResult(await reviewParticipation(input, request)));
        server.registerTool(submitTool, {
            description: `Submit ${description} once after explicit authorization.`,
            annotations: sendAnnotations, inputSchema: application.extend(specialAuthorization),
        }, async ({ confirm, confirmation, ...input }, request) => specialResult(confirm && confirmation
            ? await reviewParticipation(input, request, confirmation) : { status: 'confirmation_required' }));
    }
    server.registerTool('read_forum_activity', {
        description: 'Independently read the exact activity details and the selected account’s application status without sending anything.',
        annotations: readOnly, inputSchema: { account: accountInput, ...exactActivity },
    }, async ({ account, boardId, threadId }, { signal }) => specialResult(await access.withVerifiedAccount(account, async (options, uid) => {
        const base = { account, uid, boardId, threadId };
        const session = options.session();
        if (!session || signal.aborted)
            return { status: 'not_dispatched', ...base };
        const destination = activityURL(options.origin, threadId);
        const url = new URL(destination);
        url.searchParams.set('tsdmapp', 'json');
        url.searchParams.set('nodoc', '1');
        try {
            const response = await options.transport.request(url.href, { method: 'GET', fresh: true, session });
            if (response.status === 404 || response.status === 410)
                return { status: 'missing', ...base };
            if (response.status === 401 || response.status === 403 || response.status === 429)
                return { status: 'refused', ...base };
            if (response.status !== 200 || response.redirect !== 'none' || response.url !== url.href)
                return { status: 'invalid-response', ...base };
            const parsed = threadView.safeParse(readJson(response.body));
            if (!parsed.success)
                return { status: 'unavailable', ...base };
            const view = parsed.data;
            if (view.uid !== uid)
                return { status: 'session-changed', ...base };
            if (view.thread.tid !== threadId || view.thread.fid !== boardId)
                return { status: 'invalid-response', ...base };
            const opening = view.posts.filter(({ first }) => enabled(first));
            const activity = eventDetails(view.special);
            if (opening.length !== 1 || !activity)
                return { status: 'invalid-response', ...base };
            return { status: 'ok', ...base, postId: opening[0].pid, subject: view.thread.subject, activity,
                participation: { applied: flag(view.special.applied), canApply: flag(view.special.can_apply), canCancel: flag(view.special.can_cancel) } };
        }
        catch {
            return { status: 'unavailable', ...base };
        }
    })));
}
