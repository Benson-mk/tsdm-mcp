# Ticket 54 quiet unread notice polling

## Observable failures specified before implementation

- Omitting `policy` must read the regular route and report it. Strict quiet must use the quiet route through all pages. Authorized fallback may switch once only after qualified first-page unavailability and must retain the original lower bound and accepted-page budget.
- A quiet challenge, throttle, refusal, redirect, mismatched viewer or continuation failure must dispatch zero regular fallback requests. A failed continuation must return accepted rows, coverage and the original lower bound. A subsequent quiet read must use the retained lower bound and stay on the quiet route.
- Scans and retries must dispatch zero acknowledgement effects, including native notice-opening GETs. Marking requires a separate confirmation, an eligible fresh account-wide SDK poll and the same verified forum session. A prior scan cannot supply the proof for an incomplete, stale or wrong-session mark. A confirmed fresh mark may clear older notices for the acting account only.
- Exercise the installed stdio launcher against a controlled fictional HTTPS forum using the #52 read faults. Record structured outcomes, ordered safe requests, counts and per-account unread state. Omit credentials, cookies and form hashes from evidence.

## Tool contract

`scan_unread_notices` accepts an approved account, `since`, optional `maxPages` and `policy`.

| Policy | Notice route |
| --- | --- |
| `regular` (default) | Read the regular plugin route. |
| `quiet-required` | Read only the quiet plugin route. |
| `quiet-with-fallback` | Try quiet first. The SDK may switch to regular once on a qualified first-page 404 or unsupported `notify` action. A regular scan may then page normally. |

`route` reports `regular`, `quiet`, `regular-fallback` or `none` when the account could not start a scan. Quiet controls the notice request route. The existing account verification and any explicitly chosen regular fallback are separate forum requests. The upstream quiet route is intended to avoid presence updates. This replay exercises the routes on a fictional forum.

Keep `nextSince` in the requesting harness. A failed continuation includes accepted rows, `window`, `accountCoverage`, `stop`, and the retained lower bound. Resume from that bound and deduplicate by notice ID. For #53 challenge recovery, preserve the original transport URL, method, query and acting session, including the quiet path and continuation. A separately reissued quiet continuation uses `quiet-required` to keep that route even if the original scan permitted fallback. Recovery must never send a `seen` request.

`mark_unread_notices_read` still requires its own `confirm: true` and obtains a fresh regular account-wide poll from `since: 0`. A successful mark can clear notices older than the displayed scan. The server requires the SDK’s proof on that same client and checks the current UID and matching session credentials immediately before dispatch. An insufficient, expired, replaced or wrong-account session sends no acknowledgement. A credential rotation can require a fresh confirm. `unknown-effect` still requires an independent read and a fresh deliberate decision before trying again.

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
  node tests/e2e/replay-54.mts "$archive"
```

The replay writes `artifacts/ticket-54.json` with archive identity, safe results, ordered requests, effect counts and per-account unread state. The #52 fault fixture supplies challenge, throttle, refusal and redirect responses. Only the successful, separately confirmed marks send `seen`, one per independent scenario.
