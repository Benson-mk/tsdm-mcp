import type { startHarness } from './harness.mjs';

type Interruption = {
  harness: Pick<Awaited<ReturnType<typeof startHarness>>, 'pid' | 'exited'>;
  acceptance: Promise<void>;
  send: () => Promise<unknown>;
};

export async function interruptAfterAcceptance({ harness, acceptance, send }: Interruption) {
  const caller = send().then(
    () => ({ outcome: 'unexpected-tool-result' }),
    () => ({ outcome: 'connection-lost', status: 'unknown', receiptReceived: false }),
  );
  const checkpoint = await Promise.race([acceptance.then(() => 'accepted'), caller]);
  if (checkpoint !== 'accepted') return { outcome: 'forum-acceptance-not-observed' };
  if (harness.pid === null) throw new Error('Expected a running MCP child');
  process.kill(harness.pid, 'SIGKILL');
  const [observed] = await Promise.all([caller, harness.exited]);
  return observed;
}
