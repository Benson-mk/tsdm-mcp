import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';

export const balances = Object.freeze({
  A: { uid: '101', spendableTsb: 3, bankTsb: 700 },
  B: { uid: '202', spendableTsb: 91, bankTsb: 800 },
});

const ajax = (body) => `<?xml version="1.0"?><root><![CDATA[${body}]]></root>`;
const token = () => randomBytes(16).toString('hex');

export async function startForum(directory) {
  const certificate = join(directory, 'fixture.crt');
  const key = join(directory, 'fixture.key');
  const opensslConfig = join(directory, 'fixture-openssl.cnf');
  await writeFile(opensslConfig, `
[req]
distinguished_name = subject
x509_extensions = extensions
prompt = no
[subject]
CN = TSDM fictional forum
[extensions]
subjectAltName = IP:127.0.0.1
`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', opensslConfig, '-keyout', key, '-out', certificate,
  ], { stdio: 'ignore' });

  const accounts = Object.fromEntries(Object.entries(balances).map(([alias, { uid }]) => [
    alias, { uid, loginField: 'username', identifier: token(), password: token() },
  ]));
  const sessions = new Map();
  const forms = new Map();
  const requests = [];
  let identityFault = null;

  function record(request, operation, actor, facts = {}) {
    requests.push({ operation, method: request.method === 'GET' ? 'GET' :
      request.method === 'POST' ? 'POST' : 'other', actor, ...facts });
  }

  function answer(response, body, status = 200) {
    response.writeHead(status, {
      'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json',
    });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'https://forum.test');
    const query = url.searchParams;
    const cookies = new Map((request.headers.cookie ?? '').split(/;\s*/).map((part) => part.split('=')));
    const actor = sessions.get(cookies.get('session')) ?? 'guest';
    if (request.method === 'GET' && url.pathname === '/plugin.php' &&
        query.get('id') === 'tsdmapp:api' && query.get('action') === 'status') {
      const observed = actor === 'A' && identityFault ? identityFault : actor;
      record(request, 'status', actor, { identity: observed });
      if (observed === 'unverified') return answer(response, { ok: 0 }, 503);
      return answer(response, {
        ok: 1, uid: balances[observed]?.uid ?? '0', version: '4.0.0', api: 4,
        v4: 1, credit_pages: ['credit_base'],
      });
    }
    if (request.method === 'GET' && url.pathname === '/home.php' && query.get('mod') === 'spacecp') {
      if (query.size === 1) {
        record(request, 'native-identity', actor, { identity: 'unverified' });
        return answer(response, '<html>Fictional identity unavailable</html>', 503);
      }
      if (query.get('ac') === 'credit' && query.get('op') === 'base') {
        record(request, 'balance', actor);
        if (actor === 'guest') return answer(response, { ok: 0 }, 403);
        const { uid, spendableTsb } = balances[actor];
        return answer(response, {
          ok: 1, type: 'credit_base', schema: 52, uid, timeoffset: 8, logs: [],
          credits: [{ id: 2, title: '天使币', value: spendableTsb }, { id: 3, title: '威望', value: 17 }],
          total: { value: 1234 },
        });
      }
    }
    if (url.pathname === '/member.php' && query.get('mod') === 'logging' && query.get('action') === 'login') {
      if (request.method === 'GET') {
        record(request, 'login-form', actor);
        const formSession = token();
        const hash = token().slice(0, 8);
        forms.set(formSession, hash);
        response.setHeader('Set-Cookie', `loginForm=${formSession}; Path=/member.php; Secure; HttpOnly`);
        return answer(response, ajax(`<form name="login" method="post" action="/member.php?mod=logging&amp;action=login&amp;loginsubmit=yes&amp;handlekey=login&amp;loginhash=fixture"><input type="hidden" name="formhash" value="${hash}"></form>`));
      }
      if (request.method === 'POST' && query.get('loginsubmit') === 'yes') {
        const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
        const alias = Object.keys(accounts).find((name) => accounts[name].identifier === body.get('username'));
        const formSession = cookies.get('loginForm');
        const hash = forms.get(formSession);
        forms.delete(formSession);
        record(request, 'login-submit', alias ?? 'unknown');
        if (!alias || accounts[alias].password !== body.get('password') || !hash || hash !== body.get('formhash')) {
          return answer(response, ajax("<script>errorhandle_login('Refused');</script>"));
        }
        const session = token();
        sessions.set(session, alias);
        response.setHeader('Set-Cookie', `session=${session}; Path=/; Secure; HttpOnly`);
        return answer(response, ajax(`<script>succeedhandle_login('/', 'Welcome', {'username':'fixture-member','uid':'${balances[alias].uid}'});</script>`));
      }
    }
    if (url.pathname === '/plugin.php' && query.get('id')?.includes('bank')) {
      record(request, 'bank', actor);
      return answer(response, { savings: balances[actor]?.bankTsb ?? 0 });
    }
    record(request, 'unexpected', actor);
    return answer(response, { ok: 0 }, 404);
  }

  const server = createServer({ key: await readFile(key), cert: await readFile(certificate) }, (request, response) => {
    handle(request, response).catch(() => {
      record(request, 'fixture-error', 'unknown');
      response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    accounts,
    certificate,
    origin: `https://127.0.0.1:${server.address().port}`,
    requests,
    setIdentityFault(fault) { identityFault = fault; },
    async close() {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
