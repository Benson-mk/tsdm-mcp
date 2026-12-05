# Read and acknowledge unread notices

Call `scan_unread_notices` with the selected approved account and an optional inclusive Unix `since` timestamp in seconds. The default is `0`. The result includes the rows observed in that time window, the forum’s first-page unread count, `window`, `accountCoverage`, `stop`, and `nextSince`. A continuation failure can return established rows with `window: "partial"` and the original lower bound. `accountCoverage: "unproven"` means the scan did not establish completion across the whole account, even if it covered the requested window. The harness chooses whether to save `nextSince` per account and how to merge repeated notices by ID.

Use `mark_unread_notices_read` with the same account and `confirm: true` only after the member chooses to mark all unread notices read, including notices older than a previous scan window. The tool performs a fresh account-wide scan. It sends the SDK’s notice-only acknowledgement on the same verified session if the scan is exhausted and the SDK has enough evidence. The optional `maxPages` applies to either tool and defaults to ten. A page limit or a missing proof prevents acknowledgement.

`cleared` is the forum’s confirmation. `newer-unread` means the forum reports that newer notices prevented clearing. `unknown-effect` means the caller lacks a trustworthy acknowledgement. A new scan can establish the current unread state. A subsequent mark requires another deliberate request. The mark response’s scan fields describe the preflight, before acknowledgement.

## Replay

Run from a clean checkout on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-24.mjs
```

The command uses public stdio MCP tools against a fictional HTTPS forum. It writes `artifacts/ticket-24.json` with candidate, SDK and fixture revisions, unread IDs before and after each case, safe inputs, ordered requests, counts and caller results. The replay exercises complete and partial scans, a subsequent scan using the original caller’s bound, cooldown, explicit confirmation, incomplete preflight, a newer-notice race, a confirmed mark, and a lost acknowledgement. The forum tracks A and B independently. Sensitive form values and raw traffic stay out of the report.

Run `node tests/e2e/replay-21.mts` after installation to verify the shared cooldown regression. Its independent 429 case runs last, after checking the same target’s current absence. The case still expects the exact failed continuation and zero writes.
