import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';

export const balances = Object.freeze({
  A: { uid: '101', spendableTsb: 3, bankTsb: 700 },
  B: { uid: '202', spendableTsb: 91, bankTsb: 800 },
});

const ajax = (body: string) => `<?xml version="1.0"?><root><![CDATA[${body}]]></root>`;
const token = () => randomBytes(16).toString('hex');

export type FixtureAccount = keyof typeof balances;
export const fixtureAccounts: readonly FixtureAccount[] = ['A', 'B'];
export type ForumRequest = { operation: string; method: 'GET' | 'POST' | 'other'; actor: string; [fact: string]: unknown };
export type ForumRoute = {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actor: string;
  session: string | null;
  uid: string;
  record: (operation: string, facts?: Record<string, unknown>) => void;
  answer: (body: string | Record<string, unknown>, status?: number) => void;
};
type IssueSession = (name: FixtureAccount) => string;
type Route<Result extends ForumRoute = ForumRoute> = (route: Result) => boolean | Promise<boolean>;
type ForumOptions = {
  handleRoute?: Route;
  statusFields?: Record<string, unknown>;
  traceSessions?: boolean;
  beforeRoute?: Route<ForumRoute & { issueSession: IssueSession; expireSession: () => boolean }>;
  afterLogin?: Route<ForumRoute & { alias: FixtureAccount; submitted: (label?: string) => void; issueSession: IssueSession }>;
};
type HeldBalance = { actor: FixtureAccount; session: string; spendableTsb: number | undefined };

export async function startForum(directory: string, { handleRoute, statusFields, traceSessions = false,
  beforeRoute, afterLogin }: ForumOptions = {}) {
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

  const credentials = (alias: FixtureAccount) => ({
    uid: balances[alias].uid, loginField: 'username', identifier: token(), password: token(),
  });
  const accounts = { A: credentials('A'), B: credentials('B') };
  const sessions = new Map<string, { actor: FixtureAccount; label: string }>();
  const wallet = new Map<FixtureAccount, number>(fixtureAccounts.map((actor) => [actor, balances[actor].spendableTsb]));
  const forms = new Map<string, string>();
  const requests: ForumRequest[] = [];
  let identityFault: FixtureAccount | 'unverified' | null = null;
  let issuedSessions = 0;
  let nextBalance: { entered: PromiseWithResolvers<HeldBalance>; released: PromiseWithResolvers<void> } | undefined;

  function record(request: IncomingMessage, operation: string, actor: string, facts: Record<string, unknown> = {}, session: string | null = null) {
    requests.push({ operation, method: request.method === 'GET' ? 'GET' :
      request.method === 'POST' ? 'POST' : 'other', actor, ...facts,
      ...(traceSessions && { session }) });
  }

  function answer(response: ServerResponse, body: string | Record<string, unknown>, status = 200) {
    response.writeHead(status, {
      'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json',
    });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', origin);
    const query = url.searchParams;
    const cookies = new Map<string, string | undefined>((request.headers.cookie ?? '').split(/;\s*/).map((part) => {
      const [name, value] = part.split('=');
      return [name, value];
    }));
    const sessionCookie = cookies.get('session');
    const signedIn = sessionCookie === undefined ? undefined : sessions.get(sessionCookie);
    const actor = signedIn?.actor ?? 'guest';
    const session = signedIn?.label ?? null;
    const log: ForumRoute['record'] = (operation, facts) => record(request, operation, actor, facts, session);
    const issueSession: IssueSession = (name) => {
      const cookie = token();
      const label = `session-${++issuedSessions}`;
      sessions.set(cookie, { actor: name, label });
      response.setHeader('Set-Cookie', `session=${cookie}; Path=/; Secure; HttpOnly`);
      return label;
    };
    const context: ForumRoute = {
      request, response, url, actor, session, uid: signedIn ? balances[signedIn.actor].uid : '0',
      record: log, answer: (body, status) => answer(response, body, status),
    };
    if (beforeRoute && await beforeRoute({ ...context, issueSession, expireSession: () => sessionCookie !== undefined && sessions.delete(sessionCookie) })) return;
    if (request.method === 'GET' && url.pathname === '/plugin.php' &&
        query.get('id') === 'tsdmapp:api' && query.get('action') === 'status') {
      const observed = actor === 'A' && identityFault ? identityFault : actor;
      log('status', { identity: observed });
      if (observed === 'unverified') return answer(response, { ok: 0 }, 503);
      return answer(response, {
        version: '4.0.0', api: 4, v4: 1, credit_pages: ['credit_base'],
        ...statusFields, ok: 1, uid: observed === 'guest' ? '0' : balances[observed].uid,
      });
    }
    if (request.method === 'GET' && url.pathname === '/home.php' && query.get('mod') === 'spacecp') {
      if (query.size === 1) {
        log('native-identity', { identity: 'unverified' });
        return answer(response, '<html>Fictional identity unavailable</html>', 503);
      }
      if (query.get('ac') === 'credit' && query.get('op') === 'base') {
        const spendableTsb = signedIn && wallet.get(signedIn.actor);
        log('balance', traceSessions && spendableTsb !== undefined ? { spendableTsb } : undefined);
        if (!signedIn) return answer(response, { ok: 0 }, 403);
        const hold = nextBalance;
        nextBalance = undefined;
        if (hold) {
          hold.entered.resolve({ actor: signedIn.actor, session: signedIn.label, spendableTsb });
          await hold.released.promise;
        }
        const { uid } = balances[signedIn.actor];
        return answer(response, {
          ok: 1, type: 'credit_base', schema: 52, uid, timeoffset: 8, logs: [],
          credits: [{ id: 2, title: '天使币', value: spendableTsb }, { id: 3, title: '威望', value: 17 }],
          total: { value: 1234 },
        });
      }
    }
    if (url.pathname === '/member.php' && query.get('mod') === 'logging' && query.get('action') === 'login') {
      if (request.method === 'GET') {
        log('login-form');
        const formSession = token();
        const hash = token().slice(0, 8);
        forms.set(formSession, hash);
        response.setHeader('Set-Cookie', `loginForm=${formSession}; Path=/member.php; Secure; HttpOnly`);
        return answer(response, ajax(`<form name="login" method="post" action="/member.php?mod=logging&amp;action=login&amp;loginsubmit=yes&amp;handlekey=login&amp;loginhash=fixture"><input type="hidden" name="formhash" value="${hash}"></form>`));
      }
      if (request.method === 'POST' && query.get('loginsubmit') === 'yes') {
        const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
        const alias = fixtureAccounts.find((name) => accounts[name].identifier === body.get('username'));
        const formSession = cookies.get('loginForm');
        const hash = formSession === undefined ? undefined : forms.get(formSession);
        if (formSession !== undefined) forms.delete(formSession);
        if (!alias || accounts[alias].password !== body.get('password') || !hash || hash !== body.get('formhash')) {
          record(request, 'login-submit', alias ?? 'unknown');
          return answer(response, ajax("<script>errorhandle_login('Refused');</script>"));
        }
        const submitted = (label?: string) => record(request, 'login-submit', alias, {}, label);
        if (afterLogin && await afterLogin({ ...context, alias, submitted, issueSession })) return;
        submitted(issueSession(alias));
        return answer(response, ajax(`<script>succeedhandle_login('/', 'Welcome', {'username':'fixture-member','uid':'${balances[alias].uid}'});</script>`));
      }
    }
    if (request.method === 'GET' && url.pathname === '/member.php' &&
        query.get('mod') === 'logging' && query.get('action') === 'logout') {
      log('logout');
      sessionCookie !== undefined && sessions.delete(sessionCookie);
      response.setHeader('Set-Cookie', 'session=; Path=/; Secure; HttpOnly; Max-Age=0');
      return answer(response, '<html>Signed out</html>');
    }
    if (url.pathname === '/plugin.php' && query.get('id')?.includes('bank')) {
      log('bank');
      return answer(response, { savings: signedIn ? balances[signedIn.actor].bankTsb : 0 });
    }
    if (handleRoute && await handleRoute(context)) return;
    log('unexpected');
    return answer(response, { ok: 0 }, 404);
  }

  const server = createServer({ key: await readFile(key), cert: await readFile(certificate) }, (request, response) => {
    handle(request, response).catch(() => {
      record(request, 'fixture-error', 'unknown');
      response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture listener.');
  const origin = `https://127.0.0.1:${address.port}`;
  return {
    accounts,
    certificate,
    origin,
    requests,
    setIdentityFault(fault: FixtureAccount | 'unverified' | null) { identityFault = fault; },
    expireSession(label: string) {
      for (const [cookie, entry] of sessions) if (entry.label === label) return sessions.delete(cookie);
      return false;
    },
    setSpendableTsb(actor: FixtureAccount, amount: number) { wallet.set(actor, amount); },
    holdNextBalance() {
      if (nextBalance) throw new Error('A fixture balance hold is already queued.');
      const entered = Promise.withResolvers<HeldBalance>();
      const released = Promise.withResolvers<void>();
      const hold = { entered, released };
      nextBalance = hold;
      return {
        entered: entered.promise,
        release() {
          if (nextBalance === hold) nextBalance = undefined;
          released.resolve();
        },
      };
    },
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
