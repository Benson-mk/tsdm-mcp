# Replay the shared account pool

Run from a clean checkout on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && npm run test:e2e && node tests/e2e/replay-18.mjs
```

The #17 regression replay writes `artifacts/ticket-17.json`. The #18 replay writes its own report at `artifacts/ticket-18.json` and exits with a nonzero status if a case fails. Both suites drive the public stdio tools against an independent fictional HTTPS forum.

For each startup order, the #18 replay creates one account pool with credentials for A and B. H1 receives approval for both accounts, H2 receives approval only for A, and H3 launches without an approval file after both approved harnesses have used A. The first harness verifies A and reads its balance before the second harness starts. The replay verifies approvals and refusal by both B’s alias and B’s known UID, with zero forum requests from H2 for either refusal.

The forum holds H1’s balance response until H2 completes its own request. This demonstrates overlap first across B and A, then across two separate A sessions. In the same-account case, the forum samples A’s balance at 3 tsb for H1, then changes it to 4 tsb before H2’s read. The original callers must receive their respective observations. The replay also closes the first harness while the second harness’s read is in flight. The surviving harness completes that read and makes a fresh read on its existing session, with zero sign-in or sign-out requests during either read. One additional scenario verifies that an incomplete unapproved B record leaves H2’s access to A available.

The report records the candidate and SDK revisions, fixture source hashes, reset states, safe inputs, pause points, ordered requests and counts, and original caller results. It uses fictional labels such as `session-1`. The internal mapping from cookie values to those labels stays in the fixture. Pool contents, credentials, cookies, raw messages, and child diagnostics stay out of the report.

## Add a domain fixture

A ticket’s independent replay can use `startForum(directory, { handleRoute, statusFields })` from `tests/e2e/forum.mjs`. Add domain dispatch in that ticket’s fixture module. The shared fixture handles login, identity, and credit balance routes first, then calls `handleRoute` for unmatched requests. The callback receives `{ request, response, url, actor, uid, session, record, answer }`. The URL uses the loopback forum’s actual origin. Call `record(operation, safeFacts)` with fictional identifiers and allowlisted facts, answer with `answer(body, status)` or the HTTP response, and return `true`. Return `false` for unmatched routes. Supply advertised capabilities with `statusFields`. The base fixture supplies the session’s UID. Existing replays can continue calling `startForum(directory)` without options.
