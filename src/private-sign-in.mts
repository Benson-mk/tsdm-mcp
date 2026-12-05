import { constants } from 'node:fs';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Cookie, CookieJar } from 'tough-cookie';
import { z } from 'zod';
import { readPrivateJson } from './config.mjs';

const browserExport = z.object({
  cookies: z.array(z.object({
    name: z.string().min(1),
    value: z.string(),
    domain: z.string().min(1),
    path: z.string().startsWith('/'),
    secure: z.boolean(),
    httpOnly: z.boolean(),
    expires: z.number().optional(),
    sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
  })),
});

export type SignInReason = 'different_member' | 'interactive_verification' | 'login_refused' | 'ordinary_sign_in_unavailable' | 'browser_requested';
export type SignInHandoff = { directory: string; request: string; session: string };

export async function openPrivateSignIn(
  root: string, { account, reason, origin }: { account: string; reason: SignInReason; origin: string },
): Promise<SignInHandoff> {
  const directory = await mkdtemp(join(root, 'sign-in-'));
  const request = join(directory, 'request.json');
  const sessionFile = 'session.json';
  try {
    await writeFile(request, `${JSON.stringify({
      account, reason, loginUrl: new URL('/member.php?mod=logging&action=login', origin).href, sessionFile,
    }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await rmdir(directory).catch(() => {});
    throw error;
  }
  return { directory, request, session: join(directory, sessionFile) };
}

export async function importForumCookies(path: string, origin: string) {
  let input: unknown;
  try {
    input = await readPrivateJson(path, constants.O_NOFOLLOW);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const { hostname } = new URL(origin);
  const jar = new CookieJar(undefined, { prefixSecurity: 'strict' });
  let imported = 0;
  for (const entry of browserExport.parse(input).cookies) {
    const domainCookie = entry.domain.startsWith('.');
    const domain = entry.domain.replace(/^\./, '').toLowerCase();
    if (hostname !== domain && !(domainCookie && hostname.endsWith(`.${domain}`))) continue;
    if (entry.expires !== undefined && entry.expires !== -1 && entry.expires * 1000 <= Date.now()) continue;
    const cookie = new Cookie({
      key: entry.name, value: entry.value || '0', path: entry.path, secure: entry.secure, httpOnly: entry.httpOnly,
      ...(domainCookie && { domain }),
      ...(entry.expires !== undefined && entry.expires !== -1 && { expires: new Date(entry.expires * 1000) }),
      ...(entry.sameSite && { sameSite: entry.sameSite.toLowerCase() }),
    });
    if (!cookie.validate()) throw new Error('Invalid forum cookie.');
    // The cookie validator rejects empty values, which browsers and the jar accept.
    cookie.value = entry.value;
    await jar.setCookie(cookie, origin);
    imported++;
  }
  if (!imported) throw new Error('The export has no current cookies for this forum.');
  await unlink(path);
  return jar;
}

export async function closePrivateSignIn(handoff: SignInHandoff | undefined) {
  if (!handoff) return;
  await unlink(handoff.session).catch(() => {});
  await unlink(handoff.request).catch(() => {});
  await rmdir(handoff.directory).catch(() => {});
}
