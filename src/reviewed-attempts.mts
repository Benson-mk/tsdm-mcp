import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lockAccount, privateDirectory, type CreditAccountAccess } from './credit-effects.mjs';
import type { AccountBlock } from './send-evidence.mjs';

export type ReviewRequest = Parameters<typeof lockAccount>[1];
export type EffectConfiguration = { origin?: string; effectDir?: string };

export function createReviewedAttempts(access: CreditAccountAccess, { origin, effectDir }: EffectConfiguration,
  scope: 'friendship' | 'special-thread' | 'forum-feedback') {
  return async function withAttempt(account: string | undefined, targetKey: string, target: Record<string, string>, request: ReviewRequest,
    run: (generation: string, dispatch: () => void) => Promise<AccountBlock>): Promise<AccountBlock> {
    const approved = access.list().find((entry) => entry.account === account);
    if (!approved) return { status: account === undefined ? 'account_required' : 'account_not_approved' };
    const { uid } = approved;
    let lock: DatabaseSync | undefined;
    let state: DatabaseSync | undefined;
    let dispatched = false;
    try {
      const directory = effectDir ?? join(homedir(), '.tsdm-mcp', 'effects');
      privateDirectory(directory);
      // All reviewed and credit effects share the lock for this forum and acting UID.
      const key = createHash('sha256').update(`${origin}\0${uid}`).digest('hex');
      lock = new DatabaseSync(join(directory, `${key}.lock.sqlite`));
      await lockAccount(lock, request, `Waiting for account ${scope} coordination`);
      const revisions = state = new DatabaseSync(join(directory, `${key}.${scope}.sqlite`));
      // Preserve the existing friendship table. Its key is the member UID.
      revisions.exec('CREATE TABLE IF NOT EXISTS revisions (member TEXT PRIMARY KEY, generation INTEGER NOT NULL)');
      const prior = revisions.prepare('SELECT CAST(generation AS TEXT) AS generation FROM revisions WHERE member = ?').get(targetKey);
      const generation = typeof prior?.generation === 'string' ? prior.generation : '0';
      return await run(generation, () => {
        if (dispatched || request.signal.aborted) throw new Error('Effect cancelled or already attempted.');
        revisions.prepare(`INSERT INTO revisions VALUES (?, 1)
          ON CONFLICT(member) DO UPDATE SET generation = generation + 1`).run(targetKey);
        dispatched = true;
      });
    } catch {
      return { status: dispatched ? 'unknown' : request.signal.aborted ? 'not_dispatched' : 'coordination_unavailable', account, uid, ...target };
    } finally {
      state?.close();
      lock?.close();
    }
  };
}
