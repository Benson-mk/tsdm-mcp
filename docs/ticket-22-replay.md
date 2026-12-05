# Reply once and account for a lost acknowledgement (#22)

Call `reply_to_thread` with `account`, `boardId`, `threadId`, and `message`. Select the acting account explicitly. The result identifies the board and thread and includes the verified UID when available.

| Status | Meaning |
| --- | --- |
| `published` | The forum acknowledged publication. `postURL` is the exact permalink. |
| `moderation` | The forum acknowledged that the reply is pending review. |
| `refused` | The forum acknowledged that it refused a dispatched reply. |
| `not_submitted` | The reply stopped before submission. `reason` describes the stop, including a refused form. |
| `unknown` | Submission was possible and the result contains no trustworthy acknowledgement. |

If the MCP connection dies before the tool result arrives, the harness records an unknown send outcome for that attempt. Use `read_forum_thread` as the original account to inspect current content after restart. The harness owns the draft and any acknowledgement it received. A content match or an empty set of matches leaves the original outcome unchanged.

The internal `withVerifiedSend` helper runs a writer in the existing verified account scope and permits at most one submission POST for that call. Writers return a `reason` for a stop or a `receipt` supported by their SDK result. The helper returns only the selected target and supported evidence. It keeps no attempt state across calls. Quote replies can reuse `sendReply` with their exact quote-form destination.

## Replay

Run in a clean checkout with Node.js 26.x on POSIX, npm, Git, and OpenSSL available.

```sh
npm ci --engine-strict && node tests/e2e/replay-22.mts
```

The fictional HTTPS forum accepts one reply and holds the acknowledgement. The reusable `interruptAfterAcceptance` test helper waits for the fixture’s acceptance checkpoint, sends `SIGKILL` to the original MCP child, and observes whether the original harness received a result. After restart the replay performs separate reads as A, with a matching post first and zero matches after the forum hides it. Both reads preserve the original harness’s unknown outcome and make zero reply submissions.

`artifacts/ticket-22.json` records the candidate and SDK revisions, fixture revisions and state, ordered requests and counts, and compared caller results. It records draft equality and matching post IDs instead of draft text. It exits nonzero if a case fails.
