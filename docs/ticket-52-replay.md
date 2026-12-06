# Read diagnostics and installed replay

`read_forum_board`, `read_forum_thread` and `scan_unread_notices` report the SDK's qualified diagnostics for the request that stopped the read. An optional `diagnostics` object contains `requestId` when the edge supplied a usable ID and `retryAfter` when the SDK qualified the guidance. A delay looks like `{"kind":"delay","seconds":12}`. A date looks like `{"kind":"date","at":"2037-10-21T07:28:00.000Z"}`. Either field can be absent. The tools expose neither the raw response headers nor the response body or redirect location.

| Outcome | Board and thread `status` | Unread notices `stop` |
| --- | --- | --- |
| Edge verification challenge on a qualified HTTP 403 or 503 | `site-challenge` | `site-challenge` |
| Ordinary HTTP 403 | `permission` | `refused` |
| HTTP 429 | `limited` | `rate-limited` |

A board or thread can also return the SDK's existing `challenge` for a recognizable verification page. An unread scan keeps the established `scan_unavailable` status for an unknown window. A partial scan retains its accepted rows, coverage and existing `nextSince`, with `status: "ok"` and the stop reason and diagnostics from the failed continuation. The requesting harness keeps this lower bound and chooses when to make a fresh call. Interactive verification belongs in the member's browser. The MCP makes no automatic challenge recovery, and a throttled account's existing local cooldown still returns `rate_limited`, `retryAfterSeconds`, and `dispatch: "not_dispatched"` on a blocked call. This local delay is separate from the server guidance.

The transport keeps the actual HTTP status, response URL and failed request headers. It stops at unapproved redirects. The existing exact-post redirect can report the landing response after validating the destination against the requested thread and post. Fetch omits the post fragment, so the discovery adapter retains the approved fragment when the landing HTTP URL matches exactly. Diagnostics from the intermediate redirect are discarded. Repeated or malformed values are qualified by the SDK independently, so an invalid retry value can coexist with a usable request ID.

## Run the replay

Use Node.js 26, npm, Git and OpenSSL. Run from a clean checkout with access to the pinned dependencies or a populated offline npm cache.

```sh
npm ci --engine-strict --ignore-scripts --no-audit --no-fund
npm run check
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive="$candidate/tsdm-mcp-0.2.0.tgz"
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund --save-exact "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-52.mts "$archive"
```

Keep `artifacts/ticket-52.json` and the exact archive together. The replay uses fictional loopback HTTPS accounts. It records case verdicts, the candidate and fixture digests, selected caller fields, ordered requests, and unchanged unread state. The matrix covers success, challenge, denial and throttle on all three read surfaces. It also checks malformed header suppression, redirect handling, the cooldown's zero-dispatch behavior, and preservation of notice rows and lower bound after a continuation challenge.

For the quiet-poll replay, install `createReadDiagnosticsFixture().handleRoute` ahead of the normal fictional notice routes. Call `failNext('quiet-notices', fault)` to inject a challenge, throttle or refusal on the first quiet GET, or pass `{ continuation: true }` to fault a quiet cursor request. The fixture records the fault's surface and the cursor when present. Compose it with the quiet-poll fixture to verify that there is no regular-route fallback or notice acknowledgement on challenge or throttle.
