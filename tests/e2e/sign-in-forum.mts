import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout } from 'node:timers/promises';
import { balances, fixtureAccounts, startForum, type FixtureAccount, type ForumRoute } from './forum.mts';

const browserPath = '/member.php?mod=logging&action=login';
const challengeForm = `<form name="login" method="post" action="/member.php?mod=logging&amp;action=login&amp;loginsubmit=yes&amp;handlekey=login&amp;loginhash=fixture">
<input type="hidden" name="formhash" value="fixtureHash">
<input type="hidden" name="seccodehash" value="fixtureChallenge"></form>`;
const browserForm = `<form method="post" action="/fixture-browser-sign-in">
<input name="username"><input name="password" type="password"><input name="answer"></form>`;
const ajax = (body: string) => `<?xml version="1.0"?><root><![CDATA[${body}]]></root>`;

async function dropBody(response: ServerResponse) {
  response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': '128' });
  response.write('<partial>');
  await setTimeout(40);
  response.destroy();
}

export type StatusFault = 'unavailable' | 'timeout' | 'limited' | 'busy';
export type LoginFault = 'lost-before-headers' | 'lost-after-headers' | 'limited' | 'refused' | 'wrong-uid';
type BalanceFault = 'signed-out' | 'lost-response';
type BrowserResponse = { status: number | undefined; cookies: string[]; body: string };

export async function startSignInForum(directory: string) {
  let statusFault: StatusFault | undefined;
  let loginFault: LoginFault | undefined;
  let challenge = false;
  let balanceFault: BalanceFault | undefined;
  const browserAnswer = randomBytes(12).toString('hex');
  const privateValues = [browserAnswer];
  async function beforeRoute({ request, response, url, record, answer, issueSession, expireSession }: ForumRoute & {
    issueSession: (name: FixtureAccount) => string; expireSession: () => boolean;
  }): Promise<boolean> {
    const query = url.searchParams;
    if (`${url.pathname}${url.search}` === browserPath && request.method === 'GET') {
      record('browser-form');
      answer(browserForm);
      return true;
    }
    if (url.pathname === '/fixture-browser-sign-in' && request.method === 'POST') {
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const alias = fixtureAccounts.find((name) => forum.accounts[name].identifier === fields.get('username'));
      if (!alias || forum.accounts[alias].password !== fields.get('password') || fields.get('answer') !== browserAnswer) {
        record('browser-refused');
        answer({ ok: 0 }, 403);
        return true;
      }
      record('browser-submit', { authenticated: alias, issued: issueSession(alias) });
      answer({ ok: 1 });
      return true;
    }
    if (statusFault && url.pathname === '/plugin.php' && query.get('action') === 'status') {
      record('status', { identity: statusFault });
      if (statusFault === 'limited') {
        response.setHeader('Retry-After', '1');
        answer({ ok: 0 }, 429);
      } else if (statusFault === 'busy') {
        answer({ ok: 0, error: 'busy', retry_after: 1 });
      } else if (statusFault === 'timeout') {
        // Leave the request open until the actual MCP transport timeout aborts it.
      } else {
        answer({ ok: 0 }, 503);
      }
      return true;
    }
    if (challenge && url.pathname === '/member.php' && query.get('action') === 'login' && query.has('infloat')) {
      record('login-form');
      answer(ajax(challengeForm));
      return true;
    }
    if (balanceFault && url.pathname === '/home.php' && query.get('op') === 'base') {
      const fault = balanceFault;
      balanceFault = undefined;
      record('balance-interrupted');
      expireSession();
      if (fault === 'lost-response') await dropBody(response);
      else answer({ ok: 0, error: 'login' }, 401);
      return true;
    }
    return false;
  }
  const forum = await startForum(directory, {
    traceSessions: true, beforeRoute,
    async afterLogin({ response, alias, submitted, issueSession, answer }) {
      const fault = loginFault;
      loginFault = undefined;
      if (!fault) return false;
      if (fault === 'refused') {
        submitted();
        answer(ajax("<script>errorhandle_login('Refused');</script>"));
      } else if (fault === 'limited') {
        submitted();
        response.setHeader('Retry-After', '1');
        answer({ ok: 0 }, 429);
      } else {
        submitted(issueSession(alias));
        if (fault === 'wrong-uid') {
          answer(ajax(`<script>succeedhandle_login('/', 'Welcome', {'username':'fixture-member','uid':'${balances.B.uid}'});</script>`));
        } else if (fault === 'lost-before-headers') {
          response.destroy();
        } else {
          await dropBody(response);
        }
      }
      return true;
    },
  });
  const certificate = await readFile(forum.certificate);

  function browserRequest(url: string | URL, fields?: Record<string, string>) {
    const target = new URL(url);
    if (target.origin !== forum.origin) throw new Error('Unexpected browser fixture origin.');
    return new Promise<BrowserResponse>((resolve, reject) => {
      const body = fields && new URLSearchParams(fields).toString();
      const req = httpsRequest(target, {
        ca: certificate, method: body ? 'POST' : 'GET',
        ...(body && { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
      }, async (response) => {
        try {
          resolve({ status: response.statusCode, cookies: response.headers['set-cookie'] ?? [],
            body: (await Array.fromAsync(response)).join('') });
        } catch (error) {
          reject(error);
        }
      });
      req.setTimeout(5_000, () => req.destroy());
      req.on('error', reject);
      req.end(body);
    });
  }

  return {
    ...forum,
    privateValues,
    setStatusFault(fault: StatusFault | undefined) { statusFault = fault; },
    setLoginFault(fault: LoginFault) { loginFault = fault; },
    setChallenge(active: boolean) { challenge = active; },
    interruptNextBalance(fault: BalanceFault = 'signed-out') { balanceFault = fault; },
    async completeBrowserSignIn(loginUrl: string, alias: FixtureAccount) {
      const form = await browserRequest(loginUrl);
      const action = /<form method="post" action="([^"]+)"/.exec(form.body)?.[1];
      if (form.status !== 200 || action !== '/fixture-browser-sign-in') throw new Error('Browser form unavailable.');
      const { identifier, password } = forum.accounts[alias];
      const reply = await browserRequest(new URL(action, loginUrl), { username: identifier, password, answer: browserAnswer });
      const value = /^session=([^;]+); Path=\/; Secure; HttpOnly$/.exec(reply.cookies[0] ?? '')?.[1];
      if (reply.status !== 200 || !value) throw new Error('Browser sign-in did not establish a cookie.');
      privateValues.push(value);
      return { cookies: [{ name: 'session', value, domain: '127.0.0.1', path: '/', secure: true, httpOnly: true, expires: -1 }] };
    },
  };
}
