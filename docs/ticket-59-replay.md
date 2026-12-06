# Ticket #59 activity replay

## Observable failures specified before implementation

- An invalid date range or an unoffered control must return no publish confirmation. A qualified review must disclose served controls and applicable cost and credit terms without publishing.
- Missing confirmation, reuse after dispatch, a different harness or account, a changed target or choice, a new forum session, and changed terms must dispatch zero effects. Two confirmations for the same operation and target must dispatch at most one effect even under concurrent harness calls.
- Activity publication must distinguish creation, refusal, moderation, browser handoff and a lost receipt. An independent signed-in read must establish the exact stored activity and opening post when the forum exposes them.
- Application and cancellation must require their own reviews. A non-POST form, an incorrect opening post or viewer, an unavailable action, an unoffered answer, and a change to served controls or costs must dispatch zero effects. An accepted application must be distinguishable from approval to attend. A lost acknowledgement must allow a fresh read without resubmitting the action.
- Tool results and replay evidence must omit application values, forum-prefilled personal fields and session credentials. Replay evidence must also omit confirmation handles. The replay must verify the submitted fields privately and retain safe request counts and state.

The behavior seam is the offline-installed MCP stdio launcher against a controlled fictional HTTPS forum.

## Tool contract

| Review | Confirm | Purpose |
| --- | --- | --- |
| `review_activity_thread` | `publish_activity_thread` | Review and publish a draft on the exact board. Supply the subject, message, and `settings` with `startsAt`, `place`, and `category`. Optional settings include `endsAt`, `city`, `capacity`, `gender`, `cost`, `credit`, `expiresAt`, `requiredProfileFields`, and `extraFields`, as offered by the editor. Dates use `YYYY-MM-DD HH:mm` in the forum member's time zone. |
| `review_activity_application` | `apply_for_activity` | Review the exact board and thread and supply `fields` keyed by served question names. Checkboxes use arrays. A review without required answers reports `input_required` with the offered questions and terms. |
| `review_activity_cancellation` | `cancel_activity_application` | Review cancellation of the acting member's existing application on the exact board and thread. Supply a cancellation message when the served form offers one. |

Select an approved `account` for each call. A `ready` review provides a short-lived `confirmation`. Repeat the exact input with that handle and `confirm: true` to send. A fresh forum read checks the terms again. Handles are session- and harness-bound. A stale or changed review requires a new review. A competing authorized attempt invalidates earlier reviews of the same operation and target.

The publication review separates organizer settings from a forum posting charge. The participation review shows the advertised participant cost and credit amount when available. Explicit extra charges, positive participation credit holds or possible refunds, and unsupported controls return `browser-handoff` for native review. The SDK's activity contract does not establish a ledger outcome for those credit effects. Supported activity submissions use POST. Both the shared dispatch guard and the SDK distinguish effectful requests by their effect marker.

`activity-applied` acknowledges the application and reports `attendanceApproval: not_established`. `activity-cancelled` acknowledges cancellation. `read_forum_activity` independently reads the exact opening post, forum-visible activity details, and the acting member's `applied`, `canApply`, and `canCancel` indicators when served. The creation receipt identifies the opening post verified by the SDK. Use the independent read for settings the forum exposes, or after an uncertain application or cancellation. A lost receipt remains `unknown` even if an independent read later establishes current state. After uncertain publication, `read_forum_board` can help locate the candidate thread before reading its exact activity details.

Results omit submitted answers, personal defaults and forum acknowledgement prose. Optional unprovided text and checkbox fields use empty values. Supply required answers and offered radio or select choices deliberately. The harness keeps drafts, answers and task history.

## Repeat the installed replay

From the ticket checkout with the pinned SDK installed, use Node 26, OpenSSL and jq. Set `npm_config_cache` to a populated offline npm cache when needed.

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
  node tests/e2e/replay-59.mts "$archive"
```

`artifacts/ticket-59.json` records installed versions, archive and launcher digests, fixture hashes, structured outcomes, ordered safe requests, forum state and effect counts. The fixture generates private answers and prefills at runtime and reports only whether the submitted values matched.
