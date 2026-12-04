export async function interruptAfterAcceptance({ harness, acceptance, send }) {
  const caller = send().then(
    () => ({ outcome: 'unexpected-tool-result' }),
    () => ({ outcome: 'connection-lost', status: 'unknown', receiptReceived: false }),
  );
  const checkpoint = await Promise.race([acceptance.then(() => 'accepted'), caller]);
  if (checkpoint !== 'accepted') return { outcome: 'forum-acceptance-not-observed' };
  process.kill(harness.pid, 'SIGKILL');
  const [observed] = await Promise.all([caller, harness.exited]);
  return observed;
}
