# Deliver an accessible forum attachment

Call `deliver_forum_attachment` with an approved `account`, exact `threadId`, `postId`, and `attachmentId`. Supply `page` when the source post is on a different thread page. The server reads the post under the selected verified account and uses the attachment link offered there. It does not accept a signed download URL as tool input.

A `delivered` result carries `file` in `structuredContent`. Decode its `base64` field according to `encoding`. `filename`, when supplied, is a hint. The harness chooses whether to save the bytes and where. A partial or failed retrieval returns no file data. The response keeps verified access, charge acknowledgement and actual debit evidence separate. An unquoted `attachcredit` offer stops before any charge request. This operation never confirms a charge.

Set `TSDM_PRIVATE_ATTACHMENT_RESULTS=1` only for a harness configured by the local user to keep the requesting call’s structured results private. Keep this variable unset when the harness cannot keep those results private. In an enabled launch, an external redirect produces `external_handoff` and an `external` object confined to the original tool result’s `structuredContent`. It is never in the text result. The object carries the intact destination and a credentialless GET contract with no referrer and manual redirects. The MCP sends no external request. A harness can choose whether to fetch independently under that contract. With the setting unset, the result is `open_source_post` with the exact original forum post URL instead. A handoff carries no bytes and establishes no later download.

If the download reports that a seller purchase is required or that access is denied, the tool returns unverified access and the exact source post. A partial file can retain verified access while delivery remains incomplete. General thread results omit signed forum attachment destinations from inline content.

## Replay

Run from a clean checkout on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict
node tests/e2e/replay-31.mts
node tests/e2e/replay-32.mts
```

The public stdio replay drives the real candidate against a fictional HTTPS forum and a distinct local storage observer. It compares the fixture bytes against the original caller’s decoded bytes using length and SHA-256. It also checks partial retrieval, an unquoted charge, separate H1 and H2 signed results while both act as A, and the source-post fallback for H3. The storage observer records actual requests, credentials and referrers. The report checks zero of each, plus zero charge requests and zero substitutions as B. `artifacts/ticket-31.json` records safe states, request order, counts and caller results. It keeps bytes, signed links, and private controls out of the evidence and captured output.

Replay 32 buys seller access and requests delivery in the same H1 session. Its report at `artifacts/ticket-32.json` records the quote, acknowledgement, access, and debit evidence separately from the received byte count and SHA-256. It compares both values with the controlled file and checks that the evidence omits file bytes and signed links.

For an offline-installed candidate, follow the [package qualification commands](releases.md#preview-and-qualify) to build the archive in a temporary directory and exercise its installed launcher. Qualification binds both reports to the archived server and checks the hashes of the replay and its fixtures.
