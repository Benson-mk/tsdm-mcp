import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { NoticeClientOptions, NoticeRequest } from 'tsdm-sdk';
import { z } from 'zod';
import type { AccountBlock, VerifiedAccountAccess } from './send-evidence.mjs';

// Keep the v0.1.0 payload keys. Missing day and packet identifiers remain inconclusive.
const targetId = z.string().regex(/^[1-9]\d*$/);
const observedId = z.string().min(1);
const markerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('check-in'), dayStart: z.number().optional() }),
  z.object({ kind: z.literal('daily-packet'), day: z.string().optional() }),
  z.object({ kind: z.literal('thread-packet'), threadId: targetId, packetId: observedId.optional() }),
  z.object({ kind: z.literal('award-packet'), threadId: targetId, linkHash: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ kind: z.literal('paid-thread-purchase'), threadId: targetId, postId: observedId }),
  z.object({ kind: z.literal('seller-attachment'), threadId: targetId, attachmentId: targetId }),
  z.object({ kind: z.literal('bounty-publish'), boardId: targetId }),
  z.object({ kind: z.literal('bounty-award'), boardId: targetId, threadId: targetId, postId: targetId }),
  z.object({ kind: z.literal('red-packet-publish'), boardId: targetId }),
  z.object({ kind: z.literal('post-rating'), boardId: targetId, threadId: targetId, postId: targetId, memberId: targetId,
    matchingRows: z.array(z.object({ creditId: targetId, score: z.int(), before: z.int().nonnegative() })).optional() }),
]);

export type CreditEffectMarker = z.infer<typeof markerSchema>;
export type BountyEffectMarker = Extract<CreditEffectMarker, { kind: 'bounty-publish' | 'bounty-award' }>;
export type PacketPublishMarker = Extract<CreditEffectMarker, { kind: 'red-packet-publish' }>;
export type RatingEffectMarker = Extract<CreditEffectMarker, { kind: 'post-rating' }>;
export type CreditAccountAccess = VerifiedAccountAccess & { list(): { account: string; uid: string }[] };
type VerifiedCreditOptions = Parameters<Parameters<CreditAccountAccess['withVerifiedAccount']>[1]>[0];
type CreditRequest = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, 'signal' | '_meta' | 'sendNotification'>;
type PendingObservation = { settled?: boolean; result: AccountBlock };
export interface CreditEffectGuard {
  transport(marker: CreditEffectMarker): NoticeClientOptions['transport'];
  bountyRevision(marker: BountyEffectMarker): string;
  packetPublishRevision(marker: PacketPublishMarker): string;
  ratingRevision(marker: RatingEffectMarker): string;
  readonly dispatched: boolean;
  settle(): void;
}

export function privateDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error('An absolute effect directory is required.');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) {
    throw new Error('The effect directory must be private and owned by the launching user.');
  }
}

function revisionTarget(marker: CreditEffectMarker) {
  if (marker.kind === 'bounty-publish') return { table: 'bounty_revisions', key: `publish:${marker.boardId}` };
  if (marker.kind === 'bounty-award') return { table: 'bounty_revisions', key: `award:${marker.threadId}` };
  if (marker.kind === 'red-packet-publish') return { table: 'packet_publish_revisions', key: marker.boardId };
  if (marker.kind === 'post-rating') return { table: 'rating_revisions', key: `${marker.threadId}:${marker.postId}` };
}

type RevisionTable = NonNullable<ReturnType<typeof revisionTarget>>['table'];

function openRevisions(db: DatabaseSync, table: RevisionTable) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (target TEXT PRIMARY KEY, generation INTEGER NOT NULL)`);
}

function readRevision(db: DatabaseSync, marker: BountyEffectMarker | PacketPublishMarker | RatingEffectMarker) {
  const { table, key } = revisionTarget(marker)!;
  openRevisions(db, table);
  const current = db.prepare(`SELECT CAST(generation AS TEXT) AS generation FROM ${table} WHERE target = ?`).get(key);
  return typeof current?.generation === 'string' ? current.generation : '0';
}

function recordAttempt(db: DatabaseSync, marker: CreditEffectMarker) {
  const insert = () => db.prepare('INSERT INTO pending VALUES (1, ?)').run(JSON.stringify(marker));
  const revision = revisionTarget(marker);
  if (!revision) { insert(); return; }
  const { key, table } = revision;
  openRevisions(db, table);
  db.exec('BEGIN IMMEDIATE');
  try {
    insert();
    db.prepare(`INSERT INTO ${table} VALUES (?, 1)
      ON CONFLICT(target) DO UPDATE SET generation = generation + 1`).run(key);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function openPending(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS pending (slot INTEGER PRIMARY KEY CHECK (slot = 1), effect TEXT NOT NULL)');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function lockAccount(db: DatabaseSync, { signal, _meta, sendNotification }: CreditRequest,
  progressMessage = 'Waiting for account credit coordination') {
  const progressToken = _meta?.progressToken;
  let notified = false;
  while (!signal?.aborted) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!(error instanceof Error) || !('errcode' in error) || error.errcode !== 5) throw error;
      if (progressToken !== undefined && !notified) {
        notified = true;
        void sendNotification({ method: 'notifications/progress', params: {
          progressToken, progress: 0, message: progressMessage,
        } }).catch(() => {});
      }
      await wait(30, undefined, { signal });
    }
  }
  throw new Error('Credit effect cancelled while waiting.');
}

export function createCreditEffectCoordinator({ origin, effectDir }: { origin?: string; effectDir?: string }) {
  return async function withCreditEffect(
    accountAccess: CreditAccountAccess,
    { account, request, onPending }: {
      account: string | undefined;
      request: CreditRequest;
      onPending?(options: NoticeClientOptions, uid: string, marker: CreditEffectMarker): Promise<PendingObservation | undefined>;
    },
    run: (options: VerifiedCreditOptions, uid: string, guard: CreditEffectGuard) => Promise<AccountBlock>,
  ): Promise<AccountBlock> {
    const { signal } = request;
    const approved = accountAccess.list().find((entry) => entry.account === account);
    if (!approved) return accountAccess.withVerifiedAccount(account, () => ({ status: 'identity_unverified', account }));
    const { uid } = approved;
    let lock: DatabaseSync | undefined;
    let pending: DatabaseSync | undefined;
    let dispatched = false;
    let kind: CreditEffectMarker['kind'] | undefined;
    try {
      const directory = effectDir ?? join(homedir(), '.tsdm-mcp', 'effects');
      privateDirectory(directory);
      const key = createHash('sha256').update(`${origin}\0${uid}`).digest('hex');
      lock = new DatabaseSync(join(directory, `${key}.lock.sqlite`));
      await lockAccount(lock, request);
      const slot = pending = openPending(join(directory, `${key}.pending.sqlite`));
      const current = slot.prepare('SELECT effect FROM pending WHERE slot = 1').get();
      const clear = () => slot.prepare('DELETE FROM pending WHERE slot = 1').run();
      if (signal?.aborted) return { status: 'not_dispatched', account, uid };
      return await accountAccess.withVerifiedAccount(account, async (options, verifiedUid, reportWrongAccount) => {
        if (verifiedUid !== uid) {
          const failure = await reportWrongAccount();
          return { status: 'wrong_account', ...(typeof failure === 'object' && failure), dispatch: 'not_dispatched' };
        }
        if (current) {
          if (typeof current.effect !== 'string') throw new Error('Invalid credit effect payload.');
          const marker = markerSchema.parse(JSON.parse(current.effect));
          const observation = await onPending?.({ ...options, transport: { request(url: string, request: NoticeRequest) {
            if (request.method === 'POST' || request.effect === true) throw new Error('A previous credit effect remains pending.');
            return options.transport.request(url, request);
          } } }, uid, marker);
          if (observation?.settled === true) clear();
          return observation?.result ?? { status: 'unknown', account, uid, pendingEffect: marker.kind };
        }
        const guard: CreditEffectGuard = {
          transport(marker) {
            return { async request(url: string, request: NoticeRequest) {
              if (signal?.aborted) throw new Error('Credit effect cancelled.');
              if (request.method === 'POST' || request.effect === true) {
                if (dispatched) throw new Error('Credit effect was already dispatched.');
                kind = marker.kind;
                // The committed marker outlives the lock and always precedes possible dispatch.
                recordAttempt(slot, marker);
                dispatched = true;
              }
              return options.transport.request(url, request);
            } };
          },
          bountyRevision: (marker) => readRevision(slot, marker),
          packetPublishRevision: (marker) => readRevision(slot, marker),
          ratingRevision: (marker) => readRevision(slot, marker),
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

export type WithCreditEffect = ReturnType<typeof createCreditEffectCoordinator>;
