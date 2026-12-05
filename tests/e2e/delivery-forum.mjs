import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';

export const threadId = '94';
export const postId = '941';
export const attachmentCases = { '611': 'complete', '612': 'partial', '613': 'credit', '614': 'external', '615': 'redirect', '616': 'purchase', '617': 'denied' };
const html = (text) => text.replaceAll('&', '&amp;');

export function createDeliveryFixture() {
  const file = Buffer.concat([Buffer.from([0, 255, 128, 1]), randomBytes(63)]);
  const signatures = new Map();
  const shares = [];
  const externalRequests = [];
  const privateValues = [];
  let storage;
  let storageOrigin;
  let nextSourceUid;

  async function startStorage(certificate, key) {
    storage = createServer({ cert: await readFile(certificate), key: await readFile(key) }, (request, response) => {
      externalRequests.push({ credentials: Boolean(request.headers.cookie || request.headers.authorization), referer: Boolean(request.headers.referer) });
      response.writeHead(302, { Location: '/second' });
      response.end();
    });
    await new Promise((resolve, reject) => { storage.once('error', reject); storage.listen(0, '127.0.0.1', resolve); });
    storageOrigin = `https://127.0.0.1:${storage.address().port}`;
  }

  function sign(aid, uid, session) {
    const value = btoa(`${aid}|${randomBytes(12).toString('hex')}|1700000000|${uid}|${threadId}`);
    signatures.set(value, { aid, session });
    privateValues.push(value);
    return `/forum.php?mod=attachment&aid=${encodeURIComponent(value)}`;
  }

  async function handleRoute({ request, response, url, actor, uid, session, record, answer }) {
    if (url.pathname !== '/forum.php') return false;
    const { searchParams: q } = url;
    if (q.get('mod') === 'viewthread' && q.get('tid') === threadId && actor === 'A') {
      const ids = Object.keys(attachmentCases);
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
    const proof = signatures.get(q.get('aid'));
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
    setNextSourceUid(uid) { nextSourceUid = uid; },
    async closeStorage() {
      if (!storage) return;
      const closed = new Promise((resolve, reject) => storage.close((error) => error ? reject(error) : resolve()));
      storage.closeAllConnections();
      await closed;
    },
  };
}
