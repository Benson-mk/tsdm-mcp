# Start a thread, quote a post and edit an own post (#23)

Select an approved acting account and exact target in each tool call. IDs are positive decimal strings.

| Tool | Inputs besides `account` and `boardId` |
| --- | --- |
| `start_forum_thread` | `subject`, `message`, optional `categoryId` for a board that requires a category |
| `quote_forum_post` | `threadId`, `quotedPostId`, `message`, optional `quotedAuthorId` if the forum’s quote link supplied it |
| `edit_own_forum_post` | `threadId`, `postId`, `kind` (`edit-first` or `edit-reply`), `message`, optional `subject` for an opening post |

A successful publication or edit returns the exact `postURL`. New-thread publication relies on the SDK’s readback of the opening post, including authorship and stored source. Quote replies preserve the selected post ID and the forum’s own quoted fields. Edits require a fresh exact-post read to establish authorship under the selected account before opening the editor.

`moderation` and `refused` report forum acknowledgement. `not_submitted` reports a proven pre-dispatch stop and gives its `reason`. After a possible submission without trustworthy evidence, the tool reports `unknown`. If the MCP process dies first, the harness records the unknown outcome from its lost connection. A deliberate current forum read can inspect the target separately.

## Replay

Run from a clean checkout with Node.js 26.x on POSIX, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-23.mts
```

The fictional forum records exact targets, quoting fields, authors, edits and submission counts. The harness checks both own-post edit modes, verifies that A cannot edit B’s post, and kills the MCP after a new thread is stored and while its HTTP response is held. Restart sends zero requests. The report contains content-equality checks, with raw draft text excluded.

`artifacts/ticket-23.json` records the candidate, SDK and fixture revisions, safe inputs, ordered requests and counts, and caller observations. The replay exits nonzero if a case fails.
