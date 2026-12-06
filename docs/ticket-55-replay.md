# Discovery views replay (#55)

## Observable failures specified before implementation

- An installed launcher missing the discovery tools cannot advertise or call them. Each advertised discovery tool must be read-only.
- A foreign URL or a URL for a different view fails without a discovery request. A redirect away from the original view is never followed. A forum refusal yields a structured error without rows or fallback to a different account.
- A guide response with a different viewer or query fails without returning rows or a continuation. A valid continuation reads exactly the next page. If the forum returns another page, the call fails without returning that page as success.
- A guide continuation used under another account or with an edited source or next query fails without a guide request. A finished listing has no continuation.
- A trend requested from a statistics page without an offered chart returns an error without requesting XML. An incomplete chart fails without returning series.
- Discovery requests perform no forum writes. The fixture records sign-in separately and compares initial and final forum content and credit state.

## Installed tool contract

`read_forum_discovery` accepts `account`, `view`, and an optional `url`. Select an approved account explicitly. URLs can be same-forum absolute URLs or paths relative to the configured forum origin. Use links returned by the forum for specific scopes.

| `view` | Default and supported scopes |
| --- | --- |
| `homepage` | Forum homepage. Follow a returned group URL to read its section and boards. |
| `guide` | Guide index. Use a guide URL to select `index`, `hot`, `digest`, `new`, `newthread`, `sofa`, or `my`, including served board, filter, search key and own thread or reply scopes. |
| `tags` | Tag cloud. Follow a tag URL to its preview, thread listing or page. |
| `rankings` | Member rankings by credit. Use a ranking URL to select member credit, posts or online time, or thread heat, replies, views or favorites. |
| `statistics` | Forum overview. Accepts forum, boards, team, moderation, member list and trend page URLs. Board statistics preserve the selected board and month and include `dailyTrend` when served inline. |
| `trend` | Forum activity trend. Accepts a statistics page URL and reads the XML chart offered by that page. The response includes ordered `labels` and `series`. |

A successful call returns `{ status: "ok", account, uid, view }`. The `view.kind` identifies the result, with `tags` for the tag cloud and `tag` for an individual tag. The view preserves the SDK's source URL, rows, links, pagination and scope where available. Native documents and chart XML may omit a viewer UID. These reads use the verified account session and reject an explicitly different viewer.

When a guide has a next page for the same query, the response also includes `position`. Pass it unchanged as `{ account, position }` to `continue_forum_guide`. The position is bound to the forum account, originating query and exact next page. Save it in the requesting harness. Its proof is valid in the server process that returned it. After a server restart, open the saved guide URL to obtain a new position. A finished listing omits `position`.

Failures return a structured `status` and set `isError`. Examples include `invalid`, `permission`, `login`, `wrong_account`, `incomplete`, `trend_unavailable` and `invalid_guide_position`. Invalid positions dispatch zero guide reads after account verification. A response for a different page also yields `invalid_guide_position`.

## Reproduce the installed replay

From the checkout under Node.js 26 with OpenSSL available, install the locked dependencies and run the following. Alternatively, set `archive` to an absolute path for a package built from that checkout and skip `npm pack`.

```sh
npm ci --engine-strict --ignore-scripts
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive=$(find "$candidate" -name 'tsdm-mcp-*.tgz' -print)
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-55.mts "$archive"
```

The replay uses a loopback-only fictional HTTPS forum and writes `artifacts/ticket-55.json`. The report records archive, launcher, installed SDK and fixture digests, case verdicts, compared result fields, ordered requests, and fixture state. It records login submissions separately from discovery and excludes credentials, cookies and continuation proofs.
