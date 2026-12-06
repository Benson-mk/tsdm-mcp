# Ticket #51 online-member replay

## Observable failures specified before implementation

- Missing or unapproved acting accounts and invalid scope arguments must send zero forum requests. Only `members` accepts a positive integer `page`. Only `uids` accepts `uids`, with 1–100 positive decimal strings.
- If the account check, online capability, or list cannot establish the exact viewer, the tool must return no presence data or continuation. An unavailable capability must stop before any list request.
- Following page one's `nextPage` must request that page. A response for the wrong page or scope must not be accepted. Online friends must use the friends scope, with no page or UID parameters.
- A successful UID lookup must report omitted UIDs as unknown. A response containing an unrequested member must not be accepted.
- Withheld counts must remain null and explicit zero must remain zero. An invisible count requires explicit visibility permission. A flagged invisible row without permission must cause a failure with no rows, counts or continuation.

The behavior seam is the installed MCP stdio launcher with a fictional HTTPS forum. The replay observes structured and text results and the forum's safe request trace and state.

## Tool contract

`read_online_members` takes an `account` alias from `list_approved_accounts`. The tool verifies the acting account before using its ordinary signed-in session. The SDK binds both the capability and list responses to that UID, and the MCP checks the reported viewer before returning rows.

| `scope` | Input | Successful result |
| --- | --- | --- |
| `members` (default) | Optional positive safe integer `page`, starting at 1 | `page`, `perPage`, `nextPage`, and `total` alongside visible rows. To continue, pass `nextPage` as `page` under the same acting account. `nextPage: null` means the forum offered no further page. |
| `friends` | Account only | The online friends visible to the acting account. |
| `uids` | `uids` with 1–100 decimal strings matching `[1-9][0-9]*` | Visible rows for the selected members and `unknownUids` for omitted UIDs, in first-occurrence order. An omitted UID establishes no presence or visibility status. |

Every success includes `viewer` with the account alias and UID, `scope`, `members`, `counts`, and `seeInvisible`. Forum-provided row IDs, names, group fields, activity and visibility retain their SDK representations. Nullable counts and paging totals carry no measured value. An explicit zero remains zero. `seeInvisible: true` is required for invisible counts and flagged rows. A flagged row without that permission makes the list incomplete.

Invalid input returns an input error before forum traffic. Account approval and sign-in errors use the normal account outcomes. SDK failures such as `unavailable`, `incomplete`, `login`, `session-changed`, and `invalid-response` have a `phase` and omit list data. Read failure diagnostics are included when the SDK supplies them. The requesting harness retains task history and the current page position.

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
TSDM_QUALIFICATION_ARCHIVE="$archive" \
TSDM_QUALIFICATION_LAUNCHER="$candidate/consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-51.mts
```

`artifacts/ticket-51.json` records installed versions, archive and launcher digests, fixture hashes, verified structured outcomes, ordered safe request counts and final fixture activity. The replay discards its temporary HTTPS forum, credentials and account pool.
