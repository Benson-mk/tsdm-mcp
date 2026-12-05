import type { ForumRequest, startForum } from './forum.mts';
import type { startHarness } from './harness.mts';

export type Forum = Awaited<ReturnType<typeof startForum>>;
export type Harness = Awaited<ReturnType<typeof startHarness>>;
export type { ForumRequest };
export type Facts = Record<string, unknown>;
export type Observation = { outcome: string; [fact: string]: unknown };
export type TraceEvidence = { orderedRequests: ForumRequest[]; counts: Record<string, number> };
export type ReplayCase<Evidence> = {
  id: string;
  input: Facts | null;
  faultPoint: string | null;
  harness: 'H1';
  expected: Evidence;
  observed: Evidence;
  verdict: 'pass' | 'fail';
};
export type ReplayOutcome = {
  setupFailure?: string;
  unexpectedStderr?: boolean;
  verdict?: 'pass' | 'fail';
};
