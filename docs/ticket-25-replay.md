# Read and send one-to-one private messages

Use `list_private_conversations` with the selected approved account to get peer IDs, unread flags, and previews. Listing uses the SDK’s structured list and leaves read state unchanged. If the structured list is unavailable, the result can indicate a native page is required. Opening the native list can clear the PM prompt, so there is no automatic native open.

Call `open_private_conversation` with `account`, the exact `peerId`, and `confirm: true` after the member chooses to open it. The forum may mark that conversation read. Specify `page` to request a history page. The result gives the page the forum served and the messages it returned.

After the member reviews the draft and recipient, use `send_private_message` with `account`, `peerId`, `message`, and `confirm: true`. Preparing the send opens the selected member’s chat dialog, which may mark that conversation read. The SDK keeps the form and session together and submits once. `accepted` means the forum supplied a matching acknowledgement. A `messageId` is available when the forum supplied it. `not_submitted` means the send stopped before submission. `unknown` means it may have reached the forum and the caller lacks a trustworthy acknowledgement. A deliberate open after restart shows current conversation state. Reopening the conversation cannot attribute a message to an earlier unknown send.

Previews, messages, and receipts go to the requesting harness over its own stdio connection. The server keeps no PM draft, body, receipt lookup, or automatic resend queue. The harness chooses what it retains.

## Replay

```sh
npm ci --engine-strict && node tests/e2e/replay-25.mjs
```

Use Node.js 26.x, npm, Git, and OpenSSL on a POSIX system. The replay drives the documented MCP tools against a fictional HTTPS forum. It writes `artifacts/ticket-25.json` with candidate and SDK revisions, fixture state, read flags, ordered requests, counts, and caller results. It compares private drafts, previews, and message bodies in memory. The report records comparison results and fictional IDs. It checks that the child processes emit no stderr and that the fixture directory contains only the expected configuration and TLS files after restart.
