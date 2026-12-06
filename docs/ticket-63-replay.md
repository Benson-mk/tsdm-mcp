# Ticket 63 reviewed forum feedback

## Observable failures specified before implementation

- Review and independent reads must dispatch zero effects. This includes recommendation GETs. Positive and negative recommendations must use the exact offered direction and thread. A refused, disallowed, or changed choice must never select another direction.
- Rate, report and comment must address the exact board, thread, post and post author. Changing the acting account, the account session, the target, any selected values, or any offered terms after review must prevent dispatch. Missing approval and foreign, expired, or consumed confirmation must prevent dispatch.
- A rating review must disclose credit labels, allowed scores, remaining allowance and self-deduction when the forum supplies it. Unknown rating effects must coordinate with other credit activity while existing purchase cap behavior remains intact.
- Concurrent confirmations compete for one dispatch. Forum refusal, form redisplay, browser continuation and lost acknowledgement must be distinguishable. Independent reads must reflect visible ratings or comments, with no second effect. A repeated effect requires a fresh deliberate review and confirmation.
- Exercise the installed stdio launcher against a controlled fictional HTTPS forum. Keep credentials, cookies, form hashes, unpublished text and approval handles out of retained evidence. Record exact effect counts, actors, safe target IDs, methods and resulting fictional state.

## Tool contract

`review_forum_feedback` takes `account`, `target`, and `choice`. A post target includes `boardId`, `threadId`, `postId`, and the author’s `memberId`. A recommendation target includes `boardId` and `threadId`. Set `target.page` when the selected post is on a later thread page. IDs are decimal strings.

| `choice.action` | Additional choice fields |
| --- | --- |
| `rate` | `scores` keyed by offered score field, `reason`, and `notify` |
| `report` | `message` |
| `comment` | `message` and optional `items` keyed by the offered item name |
| `recommend` or `subtract` | No additional fields |

A successful review returns `ready`, the offered `terms`, and a five-minute `confirmation`. Rating terms include the visible credit labels, range, offered scores, remaining allowance, suggested reasons, notification default, and self-deduction where the SDK can establish it. An omitted self-deduction flag leaves that term unknown. Rating allowances and self-deduction are forum terms. Existing tsb purchase caps still apply to purchases only.

`submit_forum_feedback` requires the same target and choice, `confirm: true`, and the confirmation issued by this launcher. It verifies the acting account, session credentials, and fresh target, choices, terms and submission route. A different process, replacement session, changed terms, or consumed confirmation requires a fresh review. Recommendations are writes even when the SDK sends GET. Track the reviewed choice and outcome in the requesting harness.

`accepted` is a recognized SDK acknowledgement. `refused` is an explicit refusal. `redrawn` means the forum redisplayed the form. `browser-handoff` includes a safe thread or post destination and distinguishes a preparation handoff from a continuation after possible dispatch. `unknown` means the SDK could not establish a receipt. The pinned SDK exposes no separate moderation receipt for these operations. Every repeat effect requires a new review and deliberate confirmation.

Use #62’s `read_forum_activity_history` to independently read visible `ratings` or `comments` for the same board, thread and post. Pass `target.page` for the comment page and `target.threadPage` when the selected post is on a later thread page. Keep visible reasons and comments in the requesting harness when needed, and omit them from shared replay evidence. A readback is current forum state. When a rating acknowledgement is lost, the shared credit guard blocks other credit effects for that account. Reopening the exact rating review can clear the pending marker if a fresh, qualified ledger contains more matching rows for each selected nonzero score than it did before dispatch. This returns `rating_observed` with no confirmation and sends no new rating. An unavailable or inconclusive ledger keeps the marker pending.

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
  node tests/e2e/replay-63.mts "$archive"
```

The replay writes `artifacts/ticket-63.json` with archive and source hashes, structured outcomes, ordered requests, effect counts, and fictional forum state. It verifies credentials, form hashes, unpublished text and approval handles are absent from retained evidence.
