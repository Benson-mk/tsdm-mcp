# Member activity, drafts and filtered search

## Observable failures

- A selected filter disappears from the search submission, or the MCP silently broadens a filtered search to an ordinary keyword search.
- Following an offered result page submits a second search, accepts another account's position or changes the original query.
- Editing the saved filtered criteria, substituting a search ID or sort, or supplying a result link outside the returned query is rejected before a result-page request. A continuation redirect to a changed sort order is rejected without following it. An explicitly different returned keyword, full-text mode or page produces an error without rows. Unwrapping just the result cursor from a filtered position cannot turn it into a legacy position.
- A member topics or replies listing displays another target, the wrong viewer, or drops or changes its query on continuation.
- A member-activity continuation used with another approved account or an edited target or board produces no activity request. A listing that serves a different page, target or viewer produces no rows.
- A draft listing exposes the drafts of anyone other than the approved, freshly verified acting member.

The replay drives the installed stdio launcher against a fictional HTTPS forum. It compares the structured results, the fixture's received search parameters and the number of submissions. The existing ticket 20 replay exercises keyword-only calls and restoration of their positions after a launcher restart.

## Installed tool contract

Select an approved `account` alias for each call. The `uid` in the result identifies the verified acting account.

| Tool | Inputs and behavior |
| --- | --- |
| `read_forum_member_activity` | Pass `query` with `kind: "topics"` or `"replies"` and the target's positive decimal `memberId` string. For `kind: "drafts"`, the verified acting account determines the owner. Any kind accepts an optional positive decimal `boardId` string. |
| `continue_forum_member_activity` | Pass the same `account` and the unchanged `position` returned by the listing. The server verifies the owner, viewer, query and page. |
| `search_forum` | A `keyword` alone works as before. Optional filters are `authorName` or `authorId`, `boardIds`, `sinceSeconds`, `fullText`, `orderBy` (`lastpost`, `dateline`, `replies`, `views`), and `ascending`. The SDK requires a keyword or author. Search submission may use forum quota or credits. |
| `continue_forum_search` | Pass the same `account` and the unchanged `search.position`. Omit `url` for the next page, or pass an exact offered page link in the same search and sort order. Taking a continuation reads results without submitting a new search. |

Member activity returns `activity.owner` separately from the acting account. The listing includes scope, pagination, rows, and any forum-reported hidden count. Reply rows can identify an exact post. A member activity listing includes `position` when a next page is offered for its query.

Filtered search returns the request criteria in its signed `search.position` and the reported mode in `search.fullText`. A `null` mode means the forum did not report it. Both member activity and filtered search positions belong to the server process that issued them. The harness keeps the position and any task history. A restart expires the signed positions. Starting a fresh filtered search requires a deliberate call and may consume quota. Ordinary keyword searches retain the original position format and its post-restart continuation behavior. Those legacy positions use account and result-link consistency checks. The server has no historical query proof for an unsigned position.

Both continuations reject account or query mismatches. Responses use structured `status` and set `isError` on failure. Edited or expired positions produce `invalid_search_position` or `invalid_member_activity_position`. Malformed tool inputs can fail MCP input validation before account verification. The server can also report forum refusals and identity failures without returning listing rows.

## Reproduce the installed replay

Use Node.js 26 and OpenSSL. Run from the checkout that supplied the archive. To use an existing candidate, set `archive` to its absolute path and skip `npm pack`.

```sh
npm ci --engine-strict --ignore-scripts
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive=$(find "$candidate" -name 'tsdm-mcp-*.tgz' -print)
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-56.mts "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-20.mts
```

The fictional loopback HTTPS replay writes `artifacts/ticket-56.json`. It records the candidate, launcher, installed SDK and fixture digests, case verdicts, compared result fields, ordered requests, and the fixture's quota and listing state. Credentials, cookies and continuation proofs are excluded. The #20 report records the ordinary keyword and post-restart regression checks.
