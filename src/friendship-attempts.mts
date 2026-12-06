import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lockAccount, privateDirectory, type CreditAccountAccess } from './credit-effects.mjs';
import type { AccountBlock } from './send-evidence.mjs';

export function createFriendshipAttempts(access: CreditAccountAccess, { origin, effectDir }: { origin?: string; effectDir?: string }) {
  return async function withAttempt(account: string | undefined, memberId: string, request: Parameters<typeof lockAccount>[1],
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
      // Share the account lock with purchases and other credit effects. Friendship revisions have their own storage.
      const key = createHash('sha256').update(`${origin}\0${uid}`).digest('hex');
      lock = new DatabaseSync(join(directory, `${key}.lock.sqlite`));
      await lockAccount(lock, request, 'Waiting for account friendship coordination');
      const revisions = state = new DatabaseSync(join(directory, `${key}.friendship.sqlite`));
      revisions.exec('CREATE TABLE IF NOT EXISTS revisions (member TEXT PRIMARY KEY, generation INTEGER NOT NULL)');
      const prior = revisions.prepare('SELECT CAST(generation AS TEXT) AS generation FROM revisions WHERE member = ?').get(memberId);
      const generation = typeof prior?.generation === 'string' ? prior.generation : '0';
      return await run(generation, () => {
        if (dispatched || request.signal.aborted) throw new Error('Friendship effect cancelled or already attempted.');
        // Persist before handing the effect to the transport. Every review predating this attempt is stale.
        revisions.prepare(`INSERT INTO revisions VALUES (?, 1)
          ON CONFLICT(member) DO UPDATE SET generation = generation + 1`).run(memberId);
        dispatched = true;
      });
    } catch {
      return { status: dispatched ? 'unknown' : request.signal.aborted ? 'not_dispatched' : 'coordination_unavailable', account, uid, memberId };
    } finally {
      state?.close();
      lock?.close();
    }
  };
}
