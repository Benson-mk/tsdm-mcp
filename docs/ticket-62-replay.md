# Inspect activity and history for an exact thread or post (#62)

## Observable failures specified before implementation

- A request without an approved acting account cannot read a target. A thread response served to a different UID or for a different board or thread cannot authorize an activity request. For post views, a missing or duplicated post on the selected thread page cannot authorize the activity request.
- Ratings, moderation history, thread payment history, warning history and additional comments must each use the exact history route and applicable thread, post, warning subject or comment page. Reject mismatched structured identities, targets and returned comment pages without returning any rows.
- A recognized empty listing returns an empty row array. A permission refusal, missing representation, or malformed response returns unavailable without rows. Restricted moderation reasons stay omitted even if present in the wire response.
- Requests use the verified acting session throughout, including native AJAX warnings. Each view is read-only. The installed stdio replay asserts exact history requests, no effect requests, structured results and fictional visibility state. The requesting harness retains task history.

## Installed tool contract

Call `read_forum_activity_history` with `account` and a `target` object. All targets require the exact `boardId` and `threadId`. IDs are positive decimal strings. Page numbers are positive integers.

| `target.view` | Additional fields | Visible data |
| --- | --- | --- |
| `ratings` | `postId`, optional `threadPage` | Rating rows, credit scores and served totals. The forum can limit the rating ledger to its reporting window. |
| `moderation` | | Moderation rows and any forum-visible reasons. |
| `payments` | | Thread payment rows and served credit denomination. |
| `warnings` | `memberId` | Native warning history for the selected member on the thread. `memberId` selects the warning subject. |
| `comments` | `postId`, `page`, optional `threadPage` | Additional comments, served scores and pagination. `page` selects the comment page. |

For post views, `threadPage` is the thread page containing the post and defaults to the forum’s first page. The tool first checks the structured thread response for the acting UID, board, thread, and, for post views, one matching visible post. If the forum cannot establish this scope, the tool returns `unavailable`. The SDK then reads the exact history route under the same verified session. The comments result must agree with the requested comment page. Native warning and history fragments use their exact authenticated request URL to establish scope when the fragment omits identifiers.

`ok` returns `account`, `uid`, `target`, and `history.rows` with any metadata the forum supplies. An empty `history.rows` represents a recognized empty listing for the requested scope. `unavailable` returns the target and a safe `reason` without rows. Reasons include `refused`, `incomplete`, `invalid`, `target_unverified`, and `session_changed`. Account selection and verification failures retain their usual account status. The requesting harness retains task history.

## Reproduce the installed replay

From the matching source checkout with Node.js 26 and OpenSSL, run the following. To reuse a candidate archive, set `archive` to its absolute path and skip `npm pack`.

```sh
npm ci --engine-strict --ignore-scripts
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive=$(find "$candidate" -name 'tsdm-mcp-*.tgz' -print)
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-62.mts "$archive"
```

The local report at `artifacts/ticket-62.json` includes installed package and SDK identity, fixture digests, exact safe history request facts, structured outcome comparisons and simulated visibility. It checks zero history effects and excludes credentials, cookies, raw responses and session tokens.
