import { randomUUID } from 'node:crypto';
import { CookieJar } from 'tough-cookie';
import { createAccountClient } from 'tsdm-sdk';

function createSession(origin, memberId) {
  const continuity = randomUUID();
  const owner = Object.freeze({ memberId, continuity });
  const cookies = new CookieJar();
  const transport = {
    async request(url, options) {
      const target = new URL(url);
      const session = options.session;
      if (target.origin !== origin || target.username || target.password ||
          (typeof session === 'string' ? session !== continuity :
            session.continuity !== continuity || session.memberId !== memberId)) {
        throw new Error('Forum request does not match its origin or session.');
      }
      const headers = new Headers(options.headers);
      headers.set('Cache-Control', 'no-cache');
      const cookie = await cookies.getCookieString(url);
      if (cookie) headers.set('Cookie', cookie);
      if (options.body !== undefined) headers.set('Content-Type', 'application/x-www-form-urlencoded');
      const response = await fetch(url, {
        method: options.method,
        headers,
        body: options.body,
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      for (const value of response.headers.getSetCookie()) {
        await cookies.setCookie(value, url, { ignoreError: true });
      }
      return {
        url: response.url,
        status: response.status,
        location: response.headers.get('location') ?? undefined,
        contentType: response.headers.get('content-type') ?? '',
        redirect: response.type === 'opaqueredirect' ? 'opaque' : response.redirected ? 'followed' : 'none',
        body: await response.text(),
      };
    },
  };
  return {
    account: createAccountClient({ origin, session: () => continuity, transport }),
    options: { origin, session: () => owner, transport },
  };
}

function verifyMember(identity, uid) {
  if (identity.kind !== 'member') return 'identity_unverified';
  if (identity.id !== uid) return 'wrong_account';
  return 'ok';
}

async function signIn(session, credentials) {
  const form = await session.account.openLoginForm();
  if (form.kind !== 'login-form' || form.needsVerificationImage) return 'sign_in_required';
  const receipt = await session.account.submitLogin(form, credentials);
  if (receipt.kind === 'signed-in' && receipt.identity.id !== credentials.uid) return 'wrong_account';
  if (receipt.kind !== 'signed-in' && receipt.kind !== 'uncertain') return 'sign_in_required';
  return verifyMember(await session.account.readIdentity(), credentials.uid);
}

export function createAccountAccess({ origin, accounts }) {
  const stateByAccount = new Map(Array.from(accounts, ([name, entry]) => [name, {
    credentials: entry, session: undefined, pending: Promise.resolve(),
  }]));

  return {
    list() {
      return Array.from(accounts, ([account, { uid }]) => ({ account, uid }));
    },
    async withVerifiedAccount(account, run) {
      if (account === undefined) return { status: 'account_required' };
      const state = stateByAccount.get(account);
      if (!state) return { status: 'account_not_approved' };

      // Keep writes to this cookie jar ordered through verification and the SDK operation.
      const operation = state.pending.then(async () => {
        const { credentials } = state;
        let session = state.session ?? createSession(origin, credentials.uid);
        const identity = await session.account.readIdentity();
        let status;
        if (identity.kind === 'guest') {
          state.session = undefined;
          session = createSession(origin, credentials.uid);
          status = await signIn(session, credentials);
        } else {
          status = verifyMember(identity, credentials.uid);
        }
        if (status === 'wrong_account') state.session = undefined;
        if (status !== 'ok') return { status, account };
        state.session = session;
        return run(session.options, credentials.uid);
      });
      state.pending = operation.then(() => undefined, () => undefined);
      return operation;
    },
  };
}
