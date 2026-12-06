# Ticket #49 member profile replay

## Observable failures specified before implementation

- Missing approval, no selected account, conflicting selectors, and invalid UIDs must cause zero forum requests.
- A similar-name response must not resolve an exact username. An explicit missing-member response must remain distinguishable from a hidden profile or an unrecognized response.
- A fresh identity check for the wrong acting account must stop before any profile request. A profile response identifying the wrong viewer, a guest, an unknown viewer, or the wrong owner must yield no profile or registration IP.
- A normal profile read must omit the registration IP even when the response contains it. An explicit request must return it only when the verified target profile shows a valid address to the acting account. Explicit withholding, ambiguous omission, and arbitrary non-address text must yield no IP. Last-visit IP, raw profile bodies, and session material must stay outside the tool results and replay report.

The replay uses the packed and installed MCP stdio launcher with a fictional HTTPS forum. It verifies MCP results and the forum's safe request trace and state. No live account is used.

## Tool contract

Both tools take `account` from `list_approved_accounts` and one selector. Use `uid` as a positive decimal string or a safe positive integer, or use `username` for a complete name. Name matching ignores letter case and surrounding whitespace. The tools use a fresh acting-account identity check and the SDK's exact owner and response-viewer checks. A successful response identifies `viewer` by account alias and UID and `owner` by username and UID. Use the returned owner UID to reference the same member in later calls.

- `lookup_forum_member` returns the verified viewer and exact owner.
- `read_forum_member_profile` also returns `representation` (`structured` or `native`) and `profile`. The profile includes the activity, credits, membership groups, titles, medals, managed forums, check-in data and other fields available through the SDK. Absent SDK values retain their nullable or empty representation.
- `read_forum_member_profile` accepts `includeRegistrationIP: true`. This adds `registrationIP` on a successful profile read. `visible` includes a validated IPv4 or IPv6 `address` from the exact profile. `hidden` indicates an explicit withholding label. `unavailable` covers blank, absent, or unrecognized values. The last-visit IP and the viewer's unread counts are outside this profile contract. The direct MCP result is the only destination for a returned registration IP.
- `missing` records an explicit missing member response. `hidden` records a forum permission denial. `unavailable` indicates that the SDK could not establish the requested data. `identity_unverified` includes a mismatched owner or a response that cannot establish its viewer. `wrong_account` indicates a reported different acting account. The tools also return the approved-account gate and applicable SDK read failures. Failure responses omit profile data and forum-supplied error text.

Task history belongs to the requesting harness. The tools use the existing account session and retain no profile history.

## Repeat the installed replay

From the ticket checkout with the pinned SDK installed, use Node 26 and OpenSSL. Run the following in a POSIX shell.

```sh
npm run build
npm run check:generated
candidate=$(mktemp -d)
filename=$(npm pack --offline --ignore-scripts --pack-destination "$candidate" --json | jq -r '.[0].filename')
archive="$candidate/$filename"
mkdir "$candidate/consumer"
printf '{"private":true}\n' > "$candidate/consumer/package.json"
npm --prefix "$candidate/consumer" install --offline --engine-strict --ignore-scripts --no-audit --no-fund --save-exact "$archive"
TSDM_QUALIFICATION_ARCHIVE="$archive" \
TSDM_QUALIFICATION_LAUNCHER="$candidate/consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-49.mts
```

`artifacts/ticket-49.json` includes the archive and launcher digests, installed versions, fixture hashes, structured outcomes, ordered safe request counts and final fixture activity. The replay generates fictional registration and last-visit addresses in memory. It compares both result representations and records only verified redacted expected values. It discards the temporary forum, credentials and account pool at the end of each run.
