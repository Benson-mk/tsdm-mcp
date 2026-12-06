import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { z } from 'zod';

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];
const children = (node: Node) => 'childNodes' in node ? node.childNodes : [];
const attr = (node: Element, name: string) => node.attrs.find((attribute) => attribute.name === name)?.value;
const hasClass = (node: Element, name: string) => attr(node, 'class')?.split(/\s+/).includes(name) ?? false;
const one = <Value,>(values: readonly Value[]): Value | undefined => values.length === 1 ? values[0] : undefined;
const packetControls = new Set(['hb_total', 'hb_shares', 'hb_split', 'hb_cond', 'hb_password', 'hb_appoint', 'hb_expire', 'hb_blessing']);
const decimal = /^[1-9]\d*$/;
const positive = z.int().positive();
const wireId = z.union([z.string().regex(decimal), positive.transform(String)]);
const wireFlag = z.union([z.literal(1), z.literal(0), z.literal('1'), z.literal('0')]).transform((value) => String(value) === '1');
export const packetCreditTitle = /^(?:天使币|天使幣)$/;
const coinLabel = /天使[币幣]/;
const feeLabel = /(?:手[续續][费費]|\bfee\b)/i;
const exactFee = /^(?:手[续續]费|手[续續]費|fee)\s*[:：]?\s*(\d+)\s*(?:天使[币幣]|tsb)?$/i;
const line = z.string().refine((value) => !/[\r\n\0]/.test(value));
export const packetSettings = z.strictObject({ total: positive, shares: positive, split: z.enum(['even', 'lucky']).optional(),
  requireReply: z.boolean().optional(), expiresAfterHours: z.string().regex(decimal).optional(),
  password: line.max(64).optional(), recipients: line.optional(), blessing: line.max(50).optional() });
type Settings = z.infer<typeof packetSettings>;

function elements(node: Node, matches: (node: Element) => boolean): Element[] {
  return children(node).flatMap((child) => [...('tagName' in child && matches(child) ? [child] : []), ...elements(child, matches)]);
}

function text(node: Node): string {
  if ('value' in node && node.nodeName === '#text') return node.value;
  if ('tagName' in node && ['script', 'style', 'template'].includes(node.tagName)) return '';
  return children(node).map(text).join(' ').replace(/\s+/g, ' ').trim();
}

function nonnegative(value: string | undefined) {
  if (value === undefined || !/^\d+$/.test(value)) return;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function disabled(node: Element): boolean {
  if (attr(node, 'disabled') !== undefined) return true;
  for (let parent = node.parentNode; parent && 'tagName' in parent; parent = parent.parentNode) {
    if (['fieldset', 'optgroup', 'select'].includes(parent.tagName) && attr(parent, 'disabled') !== undefined) return true;
  }
  return false;
}

function numericTerms(control: Element) {
  const min = attr(control, 'min');
  const max = attr(control, 'max');
  const step = attr(control, 'step');
  const minimum = min === undefined ? 1 : nonnegative(min);
  const maximum = max === undefined ? null : nonnegative(max);
  const increment = step === undefined ? 1 : nonnegative(step);
  if (!minimum || !increment || maximum === undefined || (maximum !== null && maximum < minimum)) return;
  return { minimum, maximum, increment };
}

export function nativePacketOffer(body: string) {
  const document = parse(body);
  const form = one(elements(document, (node) => node.tagName === 'form' && attr(node, 'id') === 'postform'));
  const box = form && one(elements(form, (node) => hasClass(node, 'hb-postbox')));
  if (!box) return;
  const controls = elements(box, (node) => (attr(node, 'name') ?? '').startsWith('hb_') && !disabled(node));
  if (controls.some((node) => !packetControls.has(attr(node, 'name') ?? ''))) return;
  const matching = (name: string) => controls.filter((node) => attr(node, 'name') === name);
  const editable = (name: string) => {
    const control = one(matching(name));
    return control && attr(control, 'readonly') === undefined ? control : undefined;
  };
  const total = editable('hb_total');
  const shares = editable('hb_shares');
  const expiry = editable('hb_expire');
  const blessing = editable('hb_blessing');
  if (!total || !shares || !expiry || expiry.tagName !== 'select' || !blessing) return;
  const totalBounds = numericTerms(total);
  const shareBounds = numericTerms(shares);
  const balance = one(elements(box, (node) => hasClass(node, 'hb-bal')));
  const available = balance && nonnegative(text(balance));
  if (!totalBounds || !shareBounds || available === undefined || !balance?.parentNode || !coinLabel.test(text(balance.parentNode))) return;
  const details = text(box);
  const minimumLabels = [...details.matchAll(/每份至少\s*(\d+)/g)].map((match) => nonnegative(match[1]));
  const minimumPerShare = minimumLabels.length ? one([...new Set(minimumLabels)]) : null;
  if (minimumPerShare === undefined || minimumPerShare === 0) return;
  const feeRows = elements(box, (node) => feeLabel.test(text(node)) &&
    !children(node).some((child) => 'tagName' in child && feeLabel.test(text(child))));
  const feeTerms = [...new Set(feeRows.map((node) => nonnegative(exactFee.exec(text(node))?.[1])))];
  const fee = feeTerms.length === 0 && !feeLabel.test(details) ? null : one(feeTerms);
  if (fee === undefined) return;
  const splitControls = matching('hb_split');
  if (splitControls.some((item) => attr(item, 'type') !== 'radio')) return;
  const offeredSplits = splitControls.map((item) => attr(item, 'value') === '1' ? 'lucky' : attr(item, 'value') === '2' ? 'even' : null);
  const defaultSplit: Settings['split'] = offeredSplits[splitControls.findLastIndex((item) => attr(item, 'checked') !== undefined)] ?? offeredSplits[0] ?? undefined;
  const options = elements(expiry, (node) => node.tagName === 'option' && !disabled(node));
  const offeredExpiryHours = options.map((item) => attr(item, 'value') ?? '');
  const defaultExpiry = offeredExpiryHours[options.findLastIndex((item) => attr(item, 'selected') !== undefined)] ?? offeredExpiryHours[0];
  if (!defaultSplit || offeredSplits.includes(null) || new Set(offeredSplits).size !== offeredSplits.length || !defaultExpiry ||
      offeredExpiryHours.some((value) => !decimal.test(value)) || new Set(offeredExpiryHours).size !== offeredExpiryHours.length) return;
  const reply = editable('hb_cond');
  const password = editable('hb_password');
  const recipients = editable('hb_appoint');
  if (['hb_cond', 'hb_password', 'hb_appoint'].some((name) => matching(name).length && !editable(name))) return;
  const limits = [password, recipients, blessing].map((item) => item && attr(item, 'maxlength'));
  if (limits.some((item) => item !== undefined && nonnegative(item) === undefined)) return;
  const [passwordLimit, recipientsLimit, blessingLimit] = limits.map(nonnegative);
  return { available, totalBounds, shareBounds, maxShares: shareBounds.maximum, minimumPerShare, fee, offeredSplits, defaultSplit,
    offeredExpiryHours, defaultExpiry, replyOffered: !!reply, replyDefault: !!reply && attr(reply, 'checked') !== undefined,
    passwordOffered: !!password, recipientsOffered: !!recipients, passwordLimit: passwordLimit ?? null, recipientsLimit: recipientsLimit ?? null,
    blessingLimit: blessingLimit ?? null, defaultBlessing: attr(blessing, 'value') ?? '' };
}

export function quotePacket(offer: NonNullable<ReturnType<typeof nativePacketOffer>>, selected: Settings) {
  const split = selected.split ?? offer.defaultSplit;
  const expiresAfterHours = selected.expiresAfterHours ?? offer.defaultExpiry;
  const requireReply = selected.requireReply ?? offer.replyDefault;
  const password = selected.password ?? '';
  const recipients = selected.recipients ?? '';
  const blessing = selected.blessing ?? offer.defaultBlessing;
  const { total, shares } = selected;
  const quotedDebit = total + (offer.fee ?? 0);
  const inRange = (value: number, { minimum, maximum, increment }: typeof offer.totalBounds) =>
    value >= minimum && (maximum === null || value <= maximum) && (value - minimum) % increment === 0;
  const fits = (value: string, maximum: number | null) => maximum === null || [...value].length <= maximum;
  if (!Number.isSafeInteger(quotedDebit) || !inRange(total, offer.totalBounds) || !inRange(shares, offer.shareBounds) ||
      Math.floor(total / shares) < (offer.minimumPerShare ?? 1) || (split === 'even' && total % shares !== 0) ||
      !offer.offeredSplits.includes(split) || !offer.offeredExpiryHours.includes(expiresAfterHours) ||
      (!offer.replyOffered && selected.requireReply !== undefined) || (!offer.passwordOffered && selected.password !== undefined) ||
      (!offer.recipientsOffered && selected.recipients !== undefined) || !fits(password, offer.passwordLimit) ||
      !fits(recipients, offer.recipientsLimit) || !fits(blessing, offer.blessingLimit)) return;
  const { defaultBlessing: _, ...offered } = offer;
  return { terms: { ...offered, total, shares, split, expiresAfterHours, requireReply, blessing, quotedDebit,
    hasPassword: password.length > 0, hasRecipients: recipients.length > 0 },
    settings: { total, shares, split, expiresAfterHours, blessing, ...(offer.replyOffered && { requireReply }),
      ...(offer.passwordOffered && { password }), ...(offer.recipientsOffered && { recipients }) } };
}

const packetThread = z.object({ ok: z.literal(1), type: z.literal('thread'), uid: wireId,
  thread: z.object({ tid: wireId, fid: wireId, special: z.literal(127) }),
  posts: z.array(z.object({ pid: wireId, first: wireFlag, authorid: wireId })),
  special: z.object({ type: z.literal('hongbao'), packetid: wireId, is_sender: wireFlag, sender: z.object({ uid: wireId }),
    credit: z.object({ title: z.string().regex(packetCreditTitle) }), shares: positive, split: z.enum(['even', 'lucky']),
    need_reply: wireFlag, has_password: wireFlag, appoint: wireFlag, total: positive.optional(),
    expire_hours: z.union([z.string().regex(decimal), positive.transform(String)]).optional() }) });

export function observedPacket(body: string, uid: string, boardId: string, threadId: string) {
  let input: unknown;
  try { input = JSON.parse(body); } catch { return; }
  const decoded = packetThread.safeParse(input);
  if (!decoded.success) return;
  const value = decoded.data;
  const opening = one(value.posts.filter(({ first }) => first));
  const { special } = value;
  if (value.uid !== uid || value.thread.fid !== boardId || value.thread.tid !== threadId || opening?.authorid !== uid ||
      !special.is_sender || special.sender.uid !== uid) return;
  return { postId: opening.pid, packet: { packetId: special.packetid, shares: special.shares, split: special.split,
    requireReply: special.need_reply, hasPassword: special.has_password, hasRecipients: special.appoint,
    ...(special.total !== undefined && { total: special.total }), ...(special.expire_hours !== undefined && { expiresAfterHours: special.expire_hours }) } };
}
