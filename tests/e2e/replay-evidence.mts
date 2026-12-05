import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const blockedKey = /^(?:password|cookie|cookies|set-cookie|authorization|headers|identifier|formhash|base64|destination|privateKey|token|raw)$/i;
const publicIds = new Set(['fid', 'tid', 'pid', 'ptid', 'page', 'searchid']);
const publicValues: Readonly<Partial<Record<string, readonly string[]>>> = {
  mod: ['forumdisplay', 'viewthread', 'redirect', 'forum'], goto: ['findpost'], orderby: ['lastpost'],
  ascdesc: ['desc'], searchsubmit: ['yes'],
};

function safeText(value: string): boolean {
  if (/\b(?:bearer\s+[A-Za-z0-9]|(?:token|password|formhash)=)|(?:^|\s)\/(?:private\/tmp|tmp|Users|home)\//i.test(value)) return false;
  if (!value.includes('://')) return true;
  try {
    const url = new URL(value);
    return url.origin === 'https://fictional-forum.invalid' && !url.username && !url.password && !url.hash &&
      ['/forum.php', '/search.php'].includes(url.pathname) && [...url.searchParams].every(([name, value]) =>
        publicIds.has(name) ? /^[1-9]\d*$/.test(value) : Object.hasOwn(publicValues, name) && publicValues[name]?.includes(value) === true);
  } catch { return false; }
}

export function privacySafe(value: unknown, ticket: number): boolean {
  if (typeof value === 'string') return safeText(value);
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, nested]: [string, unknown]) => !blockedKey.test(key) && safeText(key) &&
    !(ticket === 25 && ['body', 'preview'].includes(key)) && privacySafe(nested, ticket));
}

export function containsPrivateValue(text: string, values: readonly string[]) {
  return values.some((value) => value && (text.includes(value) || text.includes(encodeURIComponent(value))));
}

export function failedEvidence(ticket: number, failure = 'unsafe_evidence_omitted') {
  return { ticket, verdict: 'fail', privacyVerified: false, failure } as const;
}

export async function writeReplayEvidence<Report extends { ticket: number }>(
  path: string, report: Report, privateValues: readonly string[] = [],
) {
  const json = JSON.stringify(report, null, 2);
  const { ticket } = report;
  const serialized: unknown = JSON.parse(json);
  const safe = privacySafe(serialized, ticket) && !containsPrivateValue(json, privateValues);
  const saved = safe ? report : failedEvidence(ticket);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${safe ? json : JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  return saved;
}

export function injectReportCanary(report: object, privateValues: string[]) {
  const canary = process.env.TSDM_TEST_REPORT_CANARY;
  if (canary) {
    privateValues.push(canary);
    Object.assign(report, { unexpectedDiagnostic: canary });
  }
}

export async function probePrivateReport(script: string, path: string, ticket: number) {
  const canary = `fictional-report-canary-${randomUUID()}`;
  await rm(path, { force: true });
  const child = spawnSync(process.execPath, [script, '--capture-child', '--privacy-fault'], {
    encoding: 'utf8', maxBuffer: 8192, timeout: 90_000, env: { ...process.env, TSDM_TEST_REPORT_CANARY: canary },
  });
  let retained = false;
  let contained = false;
  try {
    const persisted = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(persisted);
    retained = isDeepStrictEqual(parsed, failedEvidence(ticket));
    contained = ![persisted, child.stdout, child.stderr].some((text) => text?.includes(canary));
  } catch { /* A missing or unreadable failure report fails the probe. */ }
  const expected = { counts: { total: 0, unexpected: 0 }, orderedRequests: [],
    caller: { retained: true, contained: true, exitedWithFailure: true } };
  const observed = { ...expected, caller: { retained, contained, exitedWithFailure: child.status === 1 } };
  return { id: 'private-canary-is-rejected-before-source-report-write', input: { injectedFictionalCanary: true },
    faultPoint: 'inject a fictional private value at the source reporting boundary after public calls', expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' };
}
