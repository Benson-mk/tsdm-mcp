import { createHash, randomUUID } from 'node:crypto';
import { CookieJar } from 'tough-cookie';
import { createAccountClient, type AccountRequest, type HostResponse, type ReplyRequest } from 'tsdm-sdk';
import { createForumRateLimit } from './forum-rate-limit.mjs';
import { closePrivateSignIn, importForumCookies, openPrivateSignIn, type SignInHandoff, type SignInReason } from './private-sign-in.mjs';

import type { AccountConfiguration, AccountCredentials } from './config.mjs';

export const forumRedirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type Cooldown = ReturnType<typeof createForumRateLimit>;
type SessionRequest = (AccountRequest | ReplyRequest) & { headers?: ConstructorParameters<typeof Headers>[0] };
type SessionResponse = HostResponse & { location?: string; headers: Record<string, string>; bytes: Uint8Array };

function createSession(origin: string, memberId: string, rateLimit: Cooldown, cookies = new CookieJar()) {
  const continuity = randomUUID();
  const owner = Object.freeze({ memberId, continuity });
  const transport = {
    async request(url: string, options: SessionRequest): Promise<SessionResponse> {
      const target = new URL(url);
      const session = options.session;
      if (target.origin !== origin || target.username || target.password ||
          (typeof session === 'string' ? session !== continuity :
            session.continuity !== continuity || session.memberId !== memberId)) {
        throw new Error('Forum request does not match its origin or session.');
      }
      // The SDK may try a native read after a rate-limited status response.
      if (rateLimit.remaining()) throw new Error('Forum cooldown is active.');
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
      let bytes: Uint8Array | undefined;
      try {
        for (const value of response.headers.getSetCookie()) {
          await cookies.setCookie(value, url, { ignoreError: true });
        }
        bytes = new Uint8Array(await response.arrayBuffer());
      } finally {
        rateLimit.observe(response, bytes && bytes.length <= 65_536 ? new TextDecoder().decode(bytes) : undefined);
      }
      return {
        url: response.url,
        status: response.status,
        location: response.headers.get('location') ?? undefined,
        contentType: response.headers.get('content-type') ?? '',
        redirect: response.type === 'opaqueredirect' ? 'opaque' : response.redirected ? 'followed' : 'none',
        headers: Object.fromEntries(response.headers),
        bytes,
        body: new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes),
      };
    },
  };
  async function credentialProof(paths: readonly string[], allowUnrecognized = false) {
    const scoped = await Promise.all(paths.map(path => cookies.getCookies(new URL(path, origin).href)));
    const found = scoped.flat();
    if (allowUnrecognized && !found.length) return null;
    // Pin session credentials while allowing ordinary presence cookies to refresh.
    const authentication = found.filter(({ key, httpOnly }) => httpOnly || /(?:^|_)(?:auth|session|sid|saltkey)$/i.test(key));
    const selected = allowUnrecognized && !authentication.length ? found : authentication;
    const values = new Set(selected.map(({ key, value, domain, path }) => JSON.stringify([key, value, domain, path])));
    return createHash('sha256').update(JSON.stringify([...values].sort())).digest('hex');
  }
  async function cookieFingerprint() {
    const stored = await cookies.serialize();
    const records = (stored?.cookies ?? []).map(({ key, value, domain, path }) => JSON.stringify([key, value, domain, path])).sort();
    return createHash('sha256').update(JSON.stringify(records)).digest('hex');
  }
  return {
    cookieFingerprint,
    noticeSessionProof: () => credentialProof(['/plugin.php']),
    account: createAccountClient({ origin, session: () => continuity, transport }),
    options: { origin, session: () => owner, transport,
      readEffectCredentialProof: () => credentialProof(['/forum.php', '/misc.php', '/plugin.php'], true) },
  };
}

type Session = ReturnType<typeof createSession>;
export type ForumSessionOptions = Session['options'];
type ResumeBlock = 'session_changed' | 'identity_unverified' | 'account_mismatch' | 'expired_or_cancelled';
type ResumeResult<Result> = { kind: 'blocked'; reason: ResumeBlock } | { kind: 'read'; result: Result };
export type ResumeOriginalRead = <Result>(current: () => boolean, read: () => Promise<Result>) => Promise<ResumeResult<Result>>;
export type CaptureOriginalRead = () => Promise<ResumeOriginalRead>;
type AttentionStatus = 'sign_in_required' | 'wrong_account' | 'session_import_invalid' | 'identity_unverified';
type Attention = { status: AttentionStatus; handoff?: SignInHandoff; imported?: Session };
type AccountState = {
  name: string;
  credentials: AccountCredentials;
  rateLimit: Cooldown;
  pending: Promise<void>;
  session?: Session;
  loginAwaitingVerification: boolean;
  attention?: Attention;
};
type SignInGuidance = { nextStep: 'private_browser_sign_in' | 'check_private_sign_in_setup'; guidance?: string };
type VerificationFailure = { status: AttentionStatus | 'rate_limited'; account: string;
  nextStep?: SignInGuidance['nextStep'] | 'deliberate_recovery'; guidance?: string; retryAfterSeconds?: number; loginDispatch?: 'possible' };
type VerificationResult = VerificationFailure | { status: 'verified'; account: string; uid: string };
type SelectionFailure = { status: 'account_required' | 'account_not_approved'; account?: never };

export function createAccountAccess({ origin, accounts, signInDir, readDefaultPurchaseCap }: AccountConfiguration) {
  const stateByAccount = new Map<string, AccountState>(Array.from(accounts, ([name, credentials]) => [name, {
    name, credentials, rateLimit: createForumRateLimit(), pending: Promise.resolve(),
    session: undefined, loginAwaitingVerification: false, attention: undefined,
  }]));

  function enqueue<Result>(state: AccountState, run: () => Promise<Result>) {
    const operation = state.pending.then(run);
    state.pending = operation.then(() => undefined, () => undefined);
    return operation;
  }

  function runForApproved<Result>(account: string | undefined, run: (state: AccountState) => Promise<Result>): SelectionFailure | Promise<Result> {
    if (account === undefined) return { status: 'account_required' };
    const state = stateByAccount.get(account);
    if (!state) return { status: 'account_not_approved' };
    // Keep the jar and recovery state ordered for this account in this process.
    return enqueue(state, () => run(state));
  }

  const configuredOrigin = () => {
    if (origin === undefined) throw new Error('An approved account requires a forum origin.');
    return origin;
  };
  const newSession = (state: AccountState, cookies?: CookieJar) =>
    createSession(configuredOrigin(), state.credentials.uid, state.rateLimit, cookies);
  const failure = (state: AccountState, status: VerificationFailure['status'],
    extra?: Omit<VerificationFailure, 'status' | 'account'>): VerificationFailure => ({ status, account: state.name, ...extra });

  function cooldown(state: AccountState) {
    const retryAfterSeconds = state.rateLimit.remaining();
    return retryAfterSeconds ? failure(state, 'rate_limited', { retryAfterSeconds }) : undefined;
  }

  async function requireAttention(state: AccountState, status: AttentionStatus, reason: SignInReason) {
    const attention = state.attention ??= { status };
    attention.status = status;
    if (signInDir && !attention.handoff) {
      try {
        attention.handoff = await openPrivateSignIn(signInDir, { account: state.name, reason, origin: configuredOrigin() });
      } catch {
        // Paths and filesystem diagnostics belong to the local user.
      }
    }
    return attentionResult(state, attention);
  }

  function privateSignInSetup(): SignInGuidance {
    return { nextStep: 'check_private_sign_in_setup',
      guidance: 'Configure TSDM_SIGN_IN_DIR as an absolute owner-only directory and restart this harness. Run recover_sign_in explicitly before starting new work.' };
  }

  function attentionResult(state: AccountState, attention: Attention, status = attention.status) {
    const handoff = attention.handoff;
    return failure(state, status, handoff ? { nextStep: 'private_browser_sign_in' } : privateSignInSetup());
  }

  async function adopt(state: AccountState, session: Session): Promise<VerificationResult> {
    state.session = session;
    state.loginAwaitingVerification = false;
    await closePrivateSignIn(state.attention?.handoff);
    state.attention = undefined;
    return { status: 'verified', account: state.name, uid: state.credentials.uid };
  }

  async function wrongAccount(state: AccountState) {
    state.session = undefined;
    state.loginAwaitingVerification = false;
    return requireAttention(state, 'wrong_account', 'different_member');
  }

  function unverified(state: AccountState) {
    const extra = state.loginAwaitingVerification
      ? { loginDispatch: 'possible', nextStep: 'deliberate_recovery' } as const : undefined;
    return failure(state, 'identity_unverified', extra);
  }

  async function verifyOrdinary(state: AccountState, deliberate: boolean): Promise<VerificationResult> {
    const limited = cooldown(state);
    if (limited) return limited;
    if (state.attention && !deliberate) return attentionResult(state, state.attention);
    // Keep the attempted jar across uncertain login replies so a later identity read can settle it.
    const session = state.session ??= newSession(state);
    const identity = await session.account.readIdentity();
    if (identity.kind === 'member') {
      return identity.id === state.credentials.uid ? adopt(state, session) : wrongAccount(state);
    }
    const afterIdentity = cooldown(state);
    if (afterIdentity) return afterIdentity;
    if (identity.kind !== 'guest' || (state.loginAwaitingVerification && !deliberate)) return unverified(state);

    const attempt = state.session = newSession(state);
    const form = await attempt.account.openLoginForm();
    const afterForm = cooldown(state);
    if (afterForm) return afterForm;
    if (form.kind === 'browser' || (form.kind === 'login-form' && form.needsVerificationImage)) {
      return requireAttention(state, 'sign_in_required', 'interactive_verification');
    }
    if (form.kind !== 'login-form') return unverified(state);

    state.loginAwaitingVerification = true;
    const receipt = await attempt.account.submitLogin(form, state.credentials);
    if (receipt.kind === 'refused' || receipt.kind === 'invalid') {
      state.loginAwaitingVerification = false;
      return requireAttention(state, 'sign_in_required', receipt.kind === 'refused' ? 'login_refused' : 'ordinary_sign_in_unavailable');
    }
    if (receipt.kind === 'signed-in' && receipt.identity.id !== state.credentials.uid) return wrongAccount(state);
    const afterSubmit = cooldown(state);
    if (afterSubmit) return { ...afterSubmit, loginDispatch: 'possible' };

    const confirmed = await attempt.account.readIdentity();
    if (confirmed.kind === 'member') {
      return confirmed.id === state.credentials.uid ? adopt(state, attempt) : wrongAccount(state);
    }
    const afterConfirmation = cooldown(state);
    return afterConfirmation ? { ...afterConfirmation, loginDispatch: 'possible' } : unverified(state);
  }

  async function verifyBrowser(state: AccountState): Promise<VerificationResult> {
    if (!signInDir) return failure(state, 'sign_in_required', privateSignInSetup());
    const limited = cooldown(state);
    if (limited) return limited;
    if (!state.attention) await requireAttention(state, 'sign_in_required', 'browser_requested');
    const attention = state.attention;
    if (!attention) throw new Error('Browser sign-in requires attention state.');
    if (!attention.handoff) return attentionResult(state, attention);
    try {
      const cookies = await importForumCookies(attention.handoff.session, configuredOrigin());
      if (cookies) attention.imported = newSession(state, cookies);
    } catch {
      return attentionResult(state, attention, 'session_import_invalid');
    }
    const session = attention.imported;
    if (!session) return attentionResult(state, attention);
    const identity = await session.account.readIdentity();
    if (identity.kind === 'member' && identity.id === state.credentials.uid) return adopt(state, session);
    if (identity.kind === 'member' || identity.kind === 'guest') attention.imported = undefined;
    if (identity.kind === 'member') return attentionResult(state, attention, 'wrong_account');
    return cooldown(state) ?? attentionResult(state, attention, 'identity_unverified');
  }

  async function captureOriginalRead(state: AccountState, session: Session): Promise<ResumeOriginalRead> {
    const fingerprint = await session.cookieFingerprint();
    return <Result,>(current: () => boolean, read: () => Promise<Result>) => enqueue(state, async (): Promise<ResumeResult<Result>> => {
      const block = (reason: ResumeBlock): ResumeResult<Result> => ({ kind: 'blocked', reason });
      if (!current()) return block('expired_or_cancelled');
      if (state.session !== session || state.attention || state.loginAwaitingVerification ||
          await session.cookieFingerprint() !== fingerprint) return block('session_changed');
      if (!current()) return block('expired_or_cancelled');
      // Probe this jar only. The ordinary verification flow can adopt or create a login.
      const identity = await session.account.readIdentity();
      if (!current()) return block('expired_or_cancelled');
      if (await session.cookieFingerprint() !== fingerprint) return block('session_changed');
      if (identity.kind !== 'member') return block('identity_unverified');
      if (identity.id !== state.credentials.uid) return block('account_mismatch');
      if (!current()) return block('expired_or_cancelled');
      return { kind: 'read', result: await read() };
    });
  }

  return {
    list() {
      return Array.from(accounts, ([account, { uid }]) => ({ account, uid }));
    },
    readDefaultPurchaseCap,
    readNoticeSessionProof(account: string | undefined, options: Session['options']) {
      const session = account === undefined ? undefined : stateByAccount.get(account)?.session;
      if (session?.options === options) return session.noticeSessionProof();
    },
    recoverSignIn(account: string | undefined, method: 'browser' | 'ordinary') {
      return runForApproved(account, (state) => method === 'browser' ? verifyBrowser(state) : verifyOrdinary(state, true));
    },
    withVerifiedAccount<Result>(
      account: string | undefined,
      run: (options: ForumSessionOptions, uid: string, reportWrongAccount: () => Promise<VerificationFailure>, capture: CaptureOriginalRead) => Result,
    ) {
      return runForApproved(account, async (state) => {
        const result = await verifyOrdinary(state, false);
        if (result.status !== 'verified') {
          return { ...result, dispatch: 'not_dispatched' as const };
        }
        const session = state.session;
        if (!session) throw new Error('Verified identity requires a forum session.');
        return run(session.options, state.credentials.uid, () => wrongAccount(state), () => captureOriginalRead(state, session));
      });
    },
  };
}
