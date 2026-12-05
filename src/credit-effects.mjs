import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';

function privateDirectory(path) {
  if (!isAbsolute(path)) throw new Error('An absolute effect directory is required.');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
    throw new Error('The effect directory must be private and owned by the launching user.');
  }
}

function openPending(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS pending (slot INTEGER PRIMARY KEY CHECK (slot = 1), effect TEXT NOT NULL)');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function lockAccount(db, { signal, _meta, sendNotification }) {
  const progressToken = _meta?.progressToken;
  let notified = false;
  while (!signal?.aborted) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (error.errcode !== 5) throw error;
      if (progressToken !== undefined && !notified) {
        notified = true;
        void sendNotification({ method: 'notifications/progress', params: {
          progressToken, progress: 0, message: 'Waiting for account credit coordination',
        } }).catch(() => {});
      }
      await wait(30, undefined, { signal });
    }
  }
  throw new Error('Credit effect cancelled while waiting.');
}

export function createCreditEffectCoordinator({ origin, effectDir }) {
  return async function withCreditEffect(accountAccess, { account, request, onPending }, run) {
    const { signal } = request;
    const approved = accountAccess.list().find((entry) => entry.account === account);
    if (!approved) return accountAccess.withVerifiedAccount(account, () => ({ status: 'identity_unverified', account }));
    const { uid } = approved;
    let lock;
    let pending;
    let dispatched = false;
    let kind;
    try {
      const directory = effectDir ?? join(homedir(), '.tsdm-mcp', 'effects');
      privateDirectory(directory);
      const key = createHash('sha256').update(`${origin}\0${uid}`).digest('hex');
      lock = new DatabaseSync(join(directory, `${key}.lock.sqlite`));
      await lockAccount(lock, request);
      pending = openPending(join(directory, `${key}.pending.sqlite`));
      const current = pending.prepare('SELECT effect FROM pending WHERE slot = 1').get();
      const clear = () => pending.prepare('DELETE FROM pending WHERE slot = 1').run();
      if (signal?.aborted) return { status: 'not_dispatched', account, uid };
      return await accountAccess.withVerifiedAccount(account, async (options, verifiedUid, reportWrongAccount) => {
        if (verifiedUid !== uid) return { ...await reportWrongAccount(), dispatch: 'not_dispatched' };
        if (current) {
          const marker = JSON.parse(current.effect);
          const observation = await onPending?.({ ...options, transport: { request(url, request) {
            if (request.method === 'POST' || request.effect === true) throw new Error('A previous credit effect remains pending.');
            return options.transport.request(url, request);
          } } }, uid, marker);
          if (observation?.settled === true) clear();
          return observation?.result ?? { status: 'unknown', account, uid, pendingEffect: marker.kind };
        }
        const guard = {
          transport(marker) {
            return { async request(url, request) {
              if (signal?.aborted) throw new Error('Credit effect cancelled.');
              if (request.method === 'POST' || request.effect === true) {
                if (dispatched) throw new Error('Credit effect was already dispatched.');
                kind = marker.kind;
                // The committed marker outlives the lock and always precedes possible dispatch.
                pending.prepare('INSERT INTO pending VALUES (1, ?)').run(JSON.stringify(marker));
                dispatched = true;
              }
              return options.transport.request(url, request);
            } };
          },
          get dispatched() { return dispatched; },
          settle() {
            if (dispatched) clear();
          },
        };
        return run(options, uid, guard);
      });
    } catch {
      return dispatched ? { status: 'unknown', account, uid, pendingEffect: kind }
        : { status: signal?.aborted ? 'not_dispatched' : 'coordination_unavailable', account, uid };
    } finally {
      pending?.close();
      // Closing the connection releases the transaction on every local exit path.
      lock?.close();
    }
  };
}
