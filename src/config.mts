import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const account = z.object({
  uid: z.string().regex(/^[1-9]\d*$/),
  loginField: z.enum(['username', 'email', 'uid']),
  identifier: z.string().min(1),
  password: z.string().min(1),
  question: z.object({ id: z.string().regex(/^[1-7]$/), answer: z.string().min(1) }).optional(),
});
const defaultPurchaseCap = z.int().nonnegative().optional();
const approvalsSchema = z.object({ accounts: z.array(alias) });
const poolSchema = z.object({
  origin: z.url({ protocol: /^https$/ }).refine((origin) => new URL(origin).origin === origin),
  accounts: z.record(z.string(), z.unknown()),
});

export type AccountCredentials = z.infer<typeof account>;
export type ReadDefaultPurchaseCap = (name: string | undefined, uid: string) => Promise<number | undefined>;
export interface AccountConfiguration {
  accounts: Map<string, AccountCredentials>;
  origin?: string;
  signInDir?: string;
  readDefaultPurchaseCap?: ReadDefaultPurchaseCap;
}

const capField = z.object({ defaultPurchaseCap: z.unknown().optional() });

export async function readPrivateJson(path: string, flags = 0): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error('Configuration files must be private files owned by the launching user.');
    }
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

export async function loadConfiguration(environment: NodeJS.ProcessEnv): Promise<AccountConfiguration> {
  const approvalsPath = environment.TSDM_HARNESS_APPROVALS;
  const approvals = approvalsPath ? approvalsSchema.parse(await readPrivateJson(approvalsPath)) : { accounts: [] };
  const accounts = new Map<string, AccountCredentials>();
  if (approvals.accounts.length === 0) return { accounts };

  async function readPool() {
    const path = environment.TSDM_ACCOUNT_POOL;
    if (!path) throw new Error('An approved harness requires an account pool.');
    return poolSchema.parse(await readPrivateJson(path));
  }
  const pool = await readPool();
  for (const name of approvals.accounts) {
    if (!Object.hasOwn(pool.accounts, name)) throw new Error('Approved account is missing from the account pool.');
    accounts.set(name, account.parse(pool.accounts[name]));
  }
  const signInDir = environment.TSDM_SIGN_IN_DIR;
  if (signInDir) {
    if (!isAbsolute(signInDir)) throw new Error('Private sign-in directory must be an absolute path.');
    const info = await stat(signInDir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error('Sign-in directory must be private and owned by the launching user.');
    }
  }
  // Re-read purchase authority when the selected account may proceed, independent of login state.
  const readDefaultPurchaseCap: ReadDefaultPurchaseCap = async (name, uid) => {
    const latest = await readPool();
    if (latest.origin !== pool.origin || name === undefined || !Object.hasOwn(latest.accounts, name) || account.parse(latest.accounts[name]).uid !== uid) {
      throw new Error('The configured acting account changed.');
    }
    const cap = defaultPurchaseCap.parse(capField.parse(latest.accounts[name]).defaultPurchaseCap);
    for (const [otherName, entry] of Object.entries(latest.accounts)) {
      if (otherName === name || !alias.safeParse(otherName).success) continue;
      const other = account.safeParse(entry);
      if (!other.success || other.data.uid !== uid) continue;
      if (defaultPurchaseCap.parse(capField.parse(entry).defaultPurchaseCap) !== cap) throw new Error('Conflicting purchase caps for one forum account.');
    }
    return cap;
  };
  return { origin: pool.origin, accounts, signInDir, readDefaultPurchaseCap };
}
