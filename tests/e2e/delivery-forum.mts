import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { z } from 'zod';
import type { ForumRoute } from './forum.mts';

export const threadId = '94';
export const postId = '941';
export const attachmentCases = { '611': 'complete', '612': 'partial', '613': 'credit', '614': 'external', '615': 'redirect', '616': 'purchase', '617': 'denied' } as const;
export type DeliveryAttachmentId = keyof typeof attachmentCases;
export const structuredFields = z.record(z.string(), z.unknown());
export const returnedFile = z.strictObject({ encoding: z.literal('base64'), base64: z.string(),
  filename: z.string(), contentType: z.literal('application/octet-stream') });
const html = (text: string) => text.replaceAll('&', '&amp;');

export function createDeliveryFixture() {
  const file = Buffer.concat([Buffer.from([0, 255, 128, 1]), randomBytes(63)]);
  const signatures = new Map<string, { aid: DeliveryAttachmentId; session: string | null }>();
  const shares: { session: string | null; destination: string }[] = [];
  const externalRequests: { credentials: boolean; referer: boolean }[] = [];
  const privateValues: string[] = [];
  let storage: ReturnType<typeof createServer> | undefined;
  let storageOrigin: string | undefined;
  let nextSourceUid: string | undefined;

  async function startStorage(certificate: string, key: string) {
    const listener = storage = createServer({ cert: await readFile(certificate), key: await readFile(key) }, (request, response) => {
      externalRequests.push({ credentials: Boolean(request.headers.cookie || request.headers.authorization), referer: Boolean(request.headers.referer) });
      response.writeHead(302, { Location: '/second' });
      response.end();
    });
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Fictional storage did not bind to a TCP address');
    storageOrigin = `https://127.0.0.1:${address.port}`;
  }

  function sign(aid: DeliveryAttachmentId, uid: string, session: string | null) {
    const value = btoa(`${aid}|${randomBytes(12).toString('hex')}|1700000000|${uid}|${threadId}`);
    signatures.set(value, { aid, session });
    privateValues.push(value);
    return `/forum.php?mod=attachment&aid=${encodeURIComponent(value)}`;
  }

  async function handleRoute({ request, response, url, actor, uid, session, record, answer }: ForumRoute) {
    if (url.pathname !== '/forum.php') return false;
    const { searchParams: q } = url;
    if (q.get('mod') === 'viewthread' && q.get('tid') === threadId && actor === 'A') {
      const ids = Object.keys(attachmentCases).filter((key): key is DeliveryAttachmentId => Object.hasOwn(attachmentCases, key));
      const responseUid = nextSourceUid;
      nextSourceUid = undefined;
      record('attachment-source', { threadId, postId, ids, ...(responseUid && { responseUid }) });
      answer(`<!doctype html><html><head><link rel="canonical" href="${url.origin}/forum.php?mod=viewthread&amp;tid=${threadId}"></head>
<body><div id="um"><strong><a href="home.php?mod=space&amp;uid=${responseUid ?? uid}">Fictional forum member</a></strong></div>
<div id="postlist"><h1 id="thread_subject">Fixture attachment source</h1><div id="post_${postId}"><div class="pcb"><div id="postmessage_${postId}">Fictional source post <a href="${html(sign('611', uid, session))}">inline attachment</a></div>
${ids.map((id) => `<dl class="tattl"><dd><p class="attnm"><a id="aid${id}" href="${html(sign(id, uid, session))}">file-${id}.bin</a></p></dd></dl>`).join('')}
</div></div></div></body></html>`);
      return true;
    }
    if (q.get('action') === 'attachcredit') {
      record('download-charge');
      answer({ ok: 0 }, 403);
      return true;
    }
    if (q.get('mod') !== 'attachment') return false;
    const signature = q.get('aid');
    const proof = signature === null ? undefined : signatures.get(signature);
    if (!proof || proof.session !== session) {
      record('invalid-attachment-source');
      answer({ ok: 0 }, 403);
      return true;
    }
    const { aid } = proof;
    const outcome = attachmentCases[aid];
    record('attachment-download', { aid, outcome });
    if (outcome === 'credit') {
      const control = randomBytes(12).toString('hex');
      privateValues.push(control);
      response.writeHead(302, { Location: `/forum.php?mod=misc&action=attachcredit&aid=${aid}&formhash=${control}` });
      response.end();
    } else if (outcome === 'purchase') {
      response.writeHead(302, { Location: `/forum.php?mod=misc&action=attachpay&aid=${aid}&tid=${threadId}` });
      response.end();
    } else if (outcome === 'denied') {
      answer('<div id="messagetext"><p>Access declined</p></div>', 403);
    } else if (outcome === 'external' || outcome === 'redirect') {
      if (!storageOrigin) throw new Error('Fictional storage has not started');
      const secret = randomBytes(24).toString('hex');
      const destination = `${storageOrigin}/object?token=${secret}&download=1`;
      privateValues.push(secret, destination);
      shares.push({ session, destination });
      response.writeHead(302, { Location: destination });
      response.end();
    } else {
      response.writeHead(outcome === 'partial' ? 206 : 200, { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="file-${aid}.bin"`,
        'Content-Length': outcome === 'partial' ? 7 : file.length,
        ...(outcome === 'partial' && { 'Content-Range': `bytes 0-6/${file.length}` }),
      });
      response.end(outcome === 'partial' ? file.subarray(0, 7) : file);
    }
    return true;
  }

  return { handleRoute, startStorage, file, shares, privateValues, externalRequests,
    setNextSourceUid(uid: string) { nextSourceUid = uid; },
    async closeStorage() {
      if (!storage) return;
      const listener = storage;
      const closed = new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
      listener.closeAllConnections();
      await closed;
    },
  };
}
