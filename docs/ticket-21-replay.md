# Save and reopen a favorite (#21)

Select the acting account in each call. Use `kind: "forum"` for a board or `kind: "thread"` for a thread. `targetId` is the board or thread ID. `recordId` identifies its entry in one account’s favorites.

| Tool | Inputs | Result |
| --- | --- | --- |
| `save_forum_favorite` | `account`, `kind`, `targetId` | `added` for a confirmed new save, `already-saved` for a confirmed existing entry, or an error status such as `uncertain` when the outcome is unresolved |
| `list_forum_favorites` | `account`, `kind`, optional `page` | The current page, `nextPage` when available, and entries with `recordId`, `targetId`, `title`, and `url` |
| `inspect_forum_favorite` | `account`, `kind`, `targetId` | `present: true` with the matching entry or `present: false` after a complete scan. An interrupted or invalid scan returns an error. |

Pass an entry’s `url` and the same account to `read_forum_board` or `read_forum_thread` to reopen it. After an uncertain save, inspect the target under the original account. Inspection reports current membership. The original attempt retains its own outcome in the caller’s history.

For changes to `src/favorites-tools.mts`, regenerate the checked-in server JavaScript with `npm run build`. Run `npm run check` to check the handler and the native `.mts` replay and fixtures, and `npm run check:generated` to verify the server output.

## Replay

Run from a clean checkout with Node.js 26.x, npm, Git, and OpenSSL available.

```sh
npm ci --engine-strict --ignore-scripts
node tests/e2e/replay-21.mts
```

The replay launches the candidate over stdio against a fictional HTTPS forum on loopback. It saves and reopens a board and a thread from A’s lists, distinguishes an existing favorite with zero save POSTs, and checks that B’s list remains independent. The fixture stores a save and drops its response. After restarting the MCP, the replay checks current membership and observes zero automatic save POSTs. It also verifies that a partial scan leaves absence unresolved.

Run `npm run qualify:v1 -- /absolute/path/to/tsdm-mcp-0.1.0.tgz` to exercise the installed launcher and verify the SHA-256 hashes of the replay and its fixtures.

`artifacts/ticket-21.json` records the candidate and SDK revisions, fixture revisions and state, safe inputs and caller results, ordered forum requests, and explicit zero counts. Fixture-local URLs use `fictional-forum.invalid`. The replay exits nonzero on failure.
