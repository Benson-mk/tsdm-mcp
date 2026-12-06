# Publish and participate in a debate (#60)

## Observable failures specified before implementation

- A review must show both positions and the forum’s offered end time, umpire, category, and applicable cost information. Missing confirmation, edited draft or settings, expired or consumed review, a changed offer, a different acting account, or a renewed session dispatch no effect. Disclosed charges and unsupported forms hand off without a write.
- Publication needs the SDK’s exact opening-post verification and both stored positions. An ambiguous response or mismatched readback is uncertain. Moderation, refusal, and browser handoff are distinct.
- A vote must bind the offered side or the exact eligible reply, its side, and the reviewed debate. A self-vote, opening post, changed offer, or mismatched choice is rejected before the vote. Each approved side or debater vote makes exactly one effectful GET. Competing harnesses share one review generation per debate and acting account, even when they choose different vote variants.
- A lost vote acknowledgement does not trigger a repeat. An independent exact read shows whatever vote state the forum makes visible. A new effect requires a fresh review and deliberate confirmation.
- The affirmative and negative editor handoffs must return the exact native reply editor for the requested side and make zero reply requests. A different selected side, malformed URL, or generic thread fallback must never be reported as a side editor.
- Use the installed stdio launcher against a fictional HTTPS forum. Retain safe request counts, structured outcomes, stored positions and vote state. Keep task history in the harness.

## Installed tool contract

| Tool | Inputs and behavior |
| --- | --- |
| `review_debate_thread` | Supply `account`, `boardId`, `subject`, `message`, `affirmative`, and `negative`. Optional `categoryId`, `endsAt`, and `umpire` select offered settings. Use the forum’s end time format, `YYYY-MM-DD HH:mm`. The review shows offered settings, defaults, category options, both positions and cost information. |
| `publish_debate_thread` | Repeat the draft and account with the returned `confirmation` and `confirm: true` after deliberate user approval. The forum editor is rechecked. A `created` result includes the SDK-verified thread ID, opening post ID and URL after both positions are read back. |
| `review_debate_vote` | Supply `account`, `boardId`, `threadId`, optional `page`, and either `selection: {"kind":"side","stand":2}` or `selection: {"kind":"debater","postId":"421"}`. Stand `1` is affirmative and `2` is negative. The review shows both positions, the exact choice and any disclosed cost. Eligible reply reviews include the reply’s stand and author ID. |
| `vote_in_debate` | Repeat the account, target, page and selection with the returned `confirmation` and `confirm: true`. The forum offer is rechecked and each dispatched attempt is one effectful GET. |
| `inspect_forum_debate` | Supply `account`, `boardId`, `threadId` and optional `page` for a fresh read of debate positions, settings, visible vote totals and the serving account’s voted flag. Unavailable totals and flags are `null`. The generic voted flag carries no side or reply ID. |
| `open_debate_side_editor` | Supply `account`, `boardId`, `threadId`, `stand` and optional `page`. A `browser-handoff` includes the validated native reply editor URL for that exact side. The call only reads the debate thread. A generic native thread yields `side-editor-unavailable`. |

Use positive decimal strings for IDs and a positive integer for `page`. The shared special-thread review is valid for five minutes in the process that issued it. It binds the approved account, verified session, operation, target, inputs, served terms and attempt generation. A different account, session or input yields `stale_review`. Changed served terms yield `changed_terms`, or the forum’s current refusal or browser handoff if the offer is no longer actionable. The review response and draft stay with the requesting harness. A positive charge or a charge with unsupported terms hands off to the native forum before using any credits. A recognized publication challenge can also require the native editor.

Side votes and exact-reply votes share one attempt generation per debate and acting account. The same guard covers all dispatch outcomes, including refusals and lost receipts. Each dispatched attempt consumes the authorization and invalidates competing reviews for that generation. Vote outcomes include `debate-position-voted`, `debater-voted`, `already-voted`, `refused`, and `unknown`. Publication can additionally return `moderation`. After `unknown`, use `inspect_forum_debate` when the exact thread ID is known. Its current state is independent of the earlier acknowledgement. Any repeat requires a new review and deliberate approval. Changes to live tallies alone do not invalidate a review.

## Reproduce the installed replay

From the matching source checkout with Node.js 26 and OpenSSL, run the following. To reuse an existing candidate, set `archive` to its absolute path and skip `npm pack`.

```sh
npm ci --engine-strict --ignore-scripts
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive=$(find "$candidate" -name 'tsdm-mcp-*.tgz' -print)
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-60.mts "$archive"
```

The replay writes `artifacts/ticket-60.json` with archive, SDK and fixture digests, expected and observed statuses, recorded request counts, and fictional stored positions and vote state. Each scenario asserts exact publication POSTs and vote GETs, zero unexpected methods and zero reply-route requests. Both native-editor scenarios also assert the exact same-origin path and query for the requested side. Credentials, cookies, confirmation tokens and private session details stay out of the report.
