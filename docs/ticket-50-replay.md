# Ticket 50 friendship replay

## Observable failures specified before implementation

- The installed tool catalog omits contacts tools, or an account or page loses its visible friend rows, group identifiers, or continuation. A similar mention name or UID must never substitute for the exact query.
- Preparation must send zero friendship effects. Reject guessed approval links and a notice whose exact ID, author and approval link were not issued to the acting account. Recheck that evidence on confirmation.
- Missing authorization, altered group/note/target, a substituted account, expired or replaced session, changed dialog terms, and duplicate or competing confirmations must cause zero additional effects.
- A qualified acknowledgement must match the request. Distinguish forum refusal, browser handoff and a lost acknowledgement. After a lost acknowledgement, a fresh friends read may establish present state. Reusing the earlier confirmation must cause zero additional effects.
- Refuse transport-level writes during review and disallow effectful GETs from any read path. Verify exact effect method, account, target and choices and final forum state through a controlled HTTPS forum.

## Tool contract

All calls select an approved account by its harness alias. Results use `account` and the verified actor `uid` where available.

| Tool | Inputs and successful result |
| --- | --- |
| `list_forum_friends` | `account`, optional `groupId` and `page`. Returns one page of `members` and offered `groups`, plus `page` and `nextPage`. |
| `list_mention_suggestions` | `account`. Returns `atplus` with `recent` and `friends`, or `native` with `names`. Native names carry no UID. |
| `search_mention_members` | `account` and `query`. A decimal query matches an exact UID. Other queries match an exact username. An empty `members` array means the plugin returned no exact match. |
| `list_incoming_friend_requests` | `account`. Returns exact `{noticeId, memberId}` pairs from visible unread friend notices, with scan coverage and its stop reason. Use both IDs in an approval review. |
| `review_friend_request` | `account`, `mode`, `memberId`, optional offered `groupId`, and optional `note` for `send` or required `noticeId` for `approve`. Notes allow up to 30 characters and respect the current form limit. The result `ready` includes the resolved `member`, selected and offered groups, applicable cost, expiry and opaque `confirmation`. |
| `send_friend_request` | Repeat the reviewed send inputs without `mode`. Pass `confirm: true` and `confirmation` only after the user deliberately authorizes the reviewed choices. |
| `approve_friend_request` | Repeat the reviewed approval inputs without `mode` and pass the same two authorization fields after the user confirms. |

A review expires after five minutes. It belongs to its original harness, verified forum session, acting account, target and inputs. On confirmation, the server verifies the acting account’s current notice, requester and served approval URL and reopens the exact form. `changed_terms` and `stale_review` require fresh review. `confirmation_required` and `request_not_visible` stop before dispatch. Ordinary account recovery uses the existing `recover_sign_in` workflow.

The structured form returns `terms.cost` as `{amount, currency}` when the forum discloses a qualified cost. `null` indicates that the structured form disclosed no cost. Unsupported cost controls and native-only dialogs return `browser_handoff` with an unsigned dialog URL. Forum outcomes include `request-sent`, `approved`, `pending`, `already-friends`, and `refused`. The SDK exposes no friendship moderation receipt. `unknown` can follow a dispatched effect with an ambiguous or missing acknowledgement. Use `list_forum_friends` independently to inspect visible current state. A further attempt requires a fresh review and deliberate confirmation.

Harnesses sharing an account use the same local `TSDM_EFFECT_DIR`, which defaults to `~/.tsdm-mcp/effects`. Friendship uses the existing account effect lock and stores only an attempt generation keyed by member UID in a separate SQLite file. The generation advances before dispatch, invalidating competing and reused reviews for that target even if the acknowledgement is lost. Keep confirmations and task history private to the requesting harness.

## Repeat the installed replay

From the source checkout with its locked dependencies installed, use Node.js 26 and OpenSSL. Run the following in a POSIX shell.

```sh
npm run build
replay_dir=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$replay_dir"
archive=$(find "$replay_dir" -maxdepth 1 -name 'tsdm-mcp-*.tgz')
mkdir "$replay_dir/consumer"
npm --prefix "$replay_dir/consumer" install --offline --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_ARCHIVE="$archive" \
TSDM_QUALIFICATION_LAUNCHER="$replay_dir/consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-50.mts
```

The replay writes `artifacts/ticket-50.json` with the archive digest, installed versions, safe structured results and request trace. The fixture expects exactly four effect POSTs, all by acting UID `101`. One request is sent, two incoming requests are approved, and one attempt receives a refusal. A competing harness waits for the account lock, the wrong account dispatches no effect, and a dropped acknowledgement is followed by an independent friends read showing the approved member. The fixture debits 2 fictional `tsb` under the reviewed terms.
