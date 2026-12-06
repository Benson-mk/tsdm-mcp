# Ticket 57 poll replay

## Observable failures specified before implementation

- The installed tool catalog fails to expose poll review, publication, vote review, confirmed voting, or voter inspection. Review must produce zero effect requests. It must show selected labels, served option limits, available settings and the selected visibility.
- Missing authorization, altered writing, altered poll choices or visibility, changed served terms, the wrong account and replaced sessions must send zero effects. A review transferred to another harness is invalid there. Concurrent use of previously issued reviews for the same acting account and target must produce at most one effect.
- The confirmed creation must record the exact opening post and choices. Refusal, moderation, browser handoff and a lost acknowledgement must be distinguishable. Transport must treat effectful GETs as writes. A later independent read may establish forum state after uncertainty. Reusing the earlier confirmation must produce zero effects.
- A vote must bind the exact board, poll and offered choice IDs. Unoffered IDs, duplicates, limits and changed served choices must stop before dispatch. The voter read must expose offered public rows and preserve a private or withheld result.
- The public seam is the installed stdio launcher against a controlled fictional HTTPS forum. Inspect structured results, safe request counts and fixture forum state. Store task history in the caller and omit review tokens, credentials and session material from the artifact.

## Tool contract

| Tool | Inputs and successful result |
| --- | --- |
| `review_poll_thread` | `account`, `boardId`, `subject`, `message`, `choices` and optional `categoryId`, `maxChoices`, `expiresAfterDays`, `resultsAfterVote`, `publicVotes`. Returns `ready` with the poll limits, editable controls, defaults, effective selection and confirmation. |
| `publish_poll_thread` | Repeat the reviewed publication inputs and supply `confirm: true` and `confirmation` after deliberate authorization. Returns `created` with the verified thread ID, opening post ID and URL, or `moderation` when the forum acknowledges the submission for review. |
| `review_poll_vote` | `account`, `boardId`, `threadId` and `choiceIds`. Returns `ready` with the offered IDs, labels, limit and the exact reviewed selection. |
| `vote_in_poll` | Repeat the reviewed vote inputs and supply `confirm: true` and `confirmation` after deliberate authorization. Returns `poll-voted` when the forum acknowledges the exact poll vote. |
| `read_poll_voters` | `account`, `threadId`, optional `optionId` and `page`. Returns one page of visible voters and pagination and option facts where served. `withheld` omits rows. |

Confirmations expire after five minutes. They bind the issuing process, verified session, acting account, operation, exact target, inputs and served terms. A mismatch or a changed preparation requires a new review. The SDK qualifies the fresh editor and vote form. Review stops at the would-be dispatch so invalid inputs cannot earn a confirmation. Reviews disclose applicable poll settings and route a nonzero or unsupported cost to `browser-handoff` with an unsigned destination. A qualified charge includes amount and currency where available.

`refused` is a forum refusal. `browser-handoff` can also mean the forum requires its native editor or interactive verification. `unknown` reports an ambiguous or missing acknowledgement after possible dispatch. Check the visible thread or voter list independently to establish current state. A further effect requires a fresh review and deliberate confirmation.

Harnesses sharing an acting account use the same local `TSDM_EFFECT_DIR`, which defaults to `~/.tsdm-mcp/effects`. The account lock is shared with friendship and credit effects. A generation keyed by operation and exact target is committed before the effect. It invalidates older competing preparations, including two poll creation reviews for the same board. Freshly reviewed independent submissions remain possible. The shared coordinator keeps generation state and the process keeps short-lived review fingerprints. The requesting harness retains writing, confirmations and task history.

## Shared special-thread adapter

Use `createSpecialWorkflow(access, config)` for special-thread effects with no credit marker. Call it with `{account, operation, target, input, confirmation, request}` and a `PrepareSpecial` adapter. `prepare({client, reads})` runs under a verified session and returns `{status: 'ready', terms, preview?, submit}` or `{status: 'stop', result}`. Before returning a ready plan, project the consent-relevant terms from the responses used by the SDK. `reads` contains the current call’s successful preparation responses and is private to the adapter. `submit` uses the session-scoped SDK form from that preparation. The runner honors the SDK `effect` flag regardless of HTTP method.

For credit effects use `createSpecialReview()` inside the existing coordinator’s verified callback. Pass the guarded `effectTransport` in the attempt argument and handle the durable marker and independent reconciliation in the credit adapter. Keep the credit lock outside verified-account access. Use a single review runner per set of paired tools so review and confirmation share the same process-local handle store.

## Repeat the installed replay

From the source checkout with its locked dependencies installed, use Node.js 26 and OpenSSL.

```sh
npm run build
replay_dir=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$replay_dir"
archive=$(find "$replay_dir" -maxdepth 1 -name 'tsdm-mcp-*.tgz')
mkdir "$replay_dir/consumer"
npm --prefix "$replay_dir/consumer" install --offline --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$replay_dir/consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-57.mts "$archive"
```

The replay writes `artifacts/ticket-57.json` with archive identity, safe results, ordered requests, effect counts and fictional end state. It expects exactly five effect POSTs covering successful, refused and moderated publications, one acknowledged vote and one recorded vote with a dropped acknowledgement. The public voter read after the dropped acknowledgement shows the recorded vote. Review, changed terms, invalid choices, competing preparations and browser handoff add zero effect requests.
