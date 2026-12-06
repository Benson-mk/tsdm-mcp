# Ticket #61 red-packet thread replay

## Observable failures specified before implementation

- An unqualified native editor, unknown credit denomination, malformed or unsupported money terms, insufficient credit, unoffered conditions, and invalid share or distribution rules must yield no confirmation or dispatch.
- Missing confirmation, changed draft or forum terms, a different account, board, session or harness, and a consumed review must dispatch zero effects. Two competing confirmations must dispatch one effect at most.
- Creation requires the exact opening post and a matching packet identity, sender, split, share count and visible conditions. A creation receipt and observed balance change are separate evidence. A lost receipt, an unverified debit or unsettled pending effect must never dispatch a repeat spend automatically.
- A forum refusal, moderation, native handoff and uncertain result must remain distinguishable. Independent packet and balance reads use the original acting account. Replay evidence must omit packet passphrases, recipient names, session material and confirmation handles.

The seam is the offline-installed MCP stdio launcher against a controlled fictional HTTPS forum.

## Tool contract

- `review_red_packet_thread` takes an approved `account`, exact `boardId`, `subject`, `message`, optional `categoryId`, and packet `settings`. Supply positive integers for `total` and `shares`. The native editor controls whether `split` (`lucky` or `even`), `requireReply`, `expiresAfterHours`, `password`, `recipients`, and `blessing` are available. Review returns the effective choices, served bounds and defaults, a quoted debit, and a short-lived `confirmation`. Review replies show only whether a passphrase or recipient restriction is selected.
- `publish_red_packet_thread` repeats the exact review arguments and requires `confirm: true` and that `confirmation`. It rechecks the original acting account, session, board, choices, native terms and spendable balance. It dispatches the qualified SDK publication once. Concurrent reviews share the account credit lock and a durable board revision, so a competing confirmation becomes stale after dispatch.
- `read_published_red_packet_thread` independently checks the exact board and thread under the original sender. It returns the packet ID, opening post ID, share count, split and visible condition flags. It includes a total or expiry when the forum establishes those values. After a lost publication receipt, use the board to locate the candidate before reading its exact packet. The existing account balance tool provides a separate current balance read.

The native packet editor must identify the spendable 天使币 balance and the verified account's credit read must corroborate it. The quoted debit is the packet funding plus a separately stated native fee when served. A null fee means the editor offered no separate fee. Ambiguous fees, additional structured posting charges, unsupported controls or challenges use `browser-handoff` for native review.

A verified opening post and packet produce `created`. The separate `balance` observation compares before and after values for the same verified credit type. Even a matching balance change does not identify a ledger transaction. Moderation, a lost or mismatched receipt, or a debit that the balance read cannot verify leaves the durable credit effect pending. This account's shared credit guard prevents subsequent automated spending while the effect remains unsettled. Read-only inspection remains available and does not clear an uncertain effect.

Publication drafts, confirmation handles and packet passphrases or recipient values belong to the requesting harness. The replay generates these values in memory, verifies their wire delivery privately and records only safe flags and state. Only the board and effect kind are persisted by the credit coordinator.

## Repeat the installed replay

From the ticket checkout with the pinned dependencies installed, use Node 26, OpenSSL and jq. Use a populated offline npm cache containing the locked SDK, parse5 and its locked dependency.

```sh
npm run build
npm run check:generated
candidate=$(mktemp -d)
filename=$(npm pack --offline --ignore-scripts --pack-destination "$candidate" --json | jq -r '.[0].filename')
archive="$candidate/$filename"
mkdir "$candidate/consumer"
printf '{"private":true}\n' > "$candidate/consumer/package.json"
npm --prefix "$candidate/consumer" install --offline --engine-strict --ignore-scripts --no-audit --no-fund --save-exact "$archive"
TSDM_QUALIFICATION_LAUNCHER="$candidate/consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-61.mts "$archive"
```

`artifacts/ticket-61.json` records installed versions, archive and launcher digests, fixture hashes, structured outcomes, ordered safe requests, final packet and balance state, and exact effect counts.
