import { z } from 'zod';

const factsSchema = z.record(z.string(), z.unknown());
const requestSchema = z.looseObject({ actor: z.string().min(1), operation: z.string().min(1), method: z.enum(['GET', 'POST']) });
export const observationSchema = z.looseObject({ orderedRequests: z.array(requestSchema),
  counts: z.record(z.string(), z.int().nonnegative()) });
const caseSchema = z.looseObject({ id: z.string().min(1), verdict: z.enum(['pass', 'fail', 'skip', 'skipped', 'not_run']),
  failures: z.array(z.string()).optional() });
export const privacyFlagsSchema = z.object({ privacyVerified: z.boolean().optional(), failureOutputSafe: z.boolean().optional(),
  unsafeCallerResult: z.boolean().optional(), unsafeReceipt: z.boolean().optional() });
const casesSchema = z.array(caseSchema).min(1);
const scenarioSchema = z.looseObject({ id: z.string().min(1), reset: factsSchema, cases: casesSchema });
export const replayStructure = z.union([
  z.object({ cases: casesSchema, scenarios: z.undefined().optional() }),
  z.object({ cases: z.undefined().optional(), scenarios: z.array(scenarioSchema).min(1) }),
]);
export const packageSchema = z.object({ name: z.string(), version: z.string(), bin: z.record(z.string(), z.string()).optional() });
export const lockSchema = z.object({ packages: z.object({ 'node_modules/tsdm-sdk': z.object({ resolved: z.string(), integrity: z.string() }) }) });
export const sdkSchema = z.object({ version: z.string() });

export type ReplayCase = z.infer<typeof caseSchema>;
export type ReplayStructure = z.infer<typeof replayStructure>;
export type Observation = z.infer<typeof observationSchema>;
