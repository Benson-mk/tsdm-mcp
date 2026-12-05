import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const blockedKey = /^(?:password|cookie|cookies|set-cookie|authorization|headers|identifier|formhash|base64|destination|privateKey|token|raw)$/i;
const publicIds = new Set(['fid', 'tid', 'pid', 'ptid', 'page', 'searchid']);
const publicValues = { mod: ['forumdisplay', 'viewthread', 'redirect', 'forum'], goto: ['findpost'], orderby: ['lastpost'],
  ascdesc: ['desc'], searchsubmit: ['yes'] };
export function privacySafe(value, ticket) {
  if (typeof value === 'string') {
    if (/\b(?:bearer\s+[A-Za-z0-9]|(?:token|password|formhash)=)|(?:^|\s)\/(?:private\/tmp|tmp|Users|home)\//i.test(value)) return false;
    if (!value.includes('://')) return true;
    try {
      const url = new URL(value);
      return url.origin === 'https://fictional-forum.invalid' && !url.username && !url.password && !url.hash &&
        ['/forum.php', '/search.php'].includes(url.pathname) && [...url.searchParams].every(([name, value]) =>
          publicIds.has(name) ? /^[1-9]\d*$/.test(value) : Object.hasOwn(publicValues, name) && publicValues[name].includes(value));
    } catch { return false; }
  }
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, nested]) => !blockedKey.test(key) &&
    !(ticket === 25 && ['body', 'preview'].includes(key)) && privacySafe(nested, ticket));
}

export function containsPrivateValue(text, values) {
  return values.some((value) => value && (text.includes(value) || text.includes(encodeURIComponent(value))));
}

export function failedEvidence(ticket, failure = 'unsafe_evidence_omitted') {
  return { ticket, verdict: 'fail', privacyVerified: false, failure };
}

export async function writeReplayEvidence(path, report, privateValues = []) {
  const json = JSON.stringify(report, null, 2);
  const { ticket } = report;
  const safe = privacySafe(report, ticket) && !containsPrivateValue(json, privateValues);
  const saved = safe ? report : failedEvidence(ticket);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${safe ? json : JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  return saved;
}

export function injectReportCanary(report, privateValues) {
  const canary = process.env.TSDM_TEST_REPORT_CANARY;
  if (canary) {
    privateValues.push(canary);
    report.unexpectedDiagnostic = canary;
  }
}

export async function probePrivateReport(script, path, ticket) {
  const canary = `fictional-report-canary-${randomUUID()}`;
  await rm(path, { force: true });
  const child = spawnSync(process.execPath, [script, '--capture-child', '--privacy-fault'], {
    encoding: 'utf8', env: { ...process.env, TSDM_TEST_REPORT_CANARY: canary },
  });
  let retained = false;
  let contained = false;
  try {
    const persisted = await readFile(path, 'utf8');
    retained = isDeepStrictEqual(JSON.parse(persisted), failedEvidence(ticket));
    contained = ![persisted, child.stdout, child.stderr].some((text) => text?.includes(canary));
  } catch { /* A missing or unreadable failure report fails the probe. */ }
  const expected = { counts: { total: 0, unexpected: 0 }, orderedRequests: [],
    caller: { retained: true, contained: true, exitedWithFailure: true } };
  const observed = { ...expected, caller: { retained, contained, exitedWithFailure: child.status === 1 } };
  return { id: 'private-canary-is-rejected-before-source-report-write', input: { injectedFictionalCanary: true },
    faultPoint: 'inject a fictional private value at the source reporting boundary after public calls', expected, observed,
    verdict: isDeepStrictEqual(expected, observed) ? 'pass' : 'fail' };
}
