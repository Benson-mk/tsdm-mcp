# Resume an eligible challenged read in a visible browser

The installed `tsdm-mcp-browser` harness accepts `read_forum_board`, `read_forum_thread` or `scan_unread_notices` and a JSON object with the ordinary tool inputs. It uses the approved account files and starts a single installed stdio server. Set `TSDM_BROWSER_EXECUTABLE` to a Chromium executable. For example, on macOS with Chrome installed:

```sh
export TSDM_BROWSER_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
tsdm-mcp-browser read_forum_board '{"account":"A","url":"/forum.php?mod=forumdisplay&fid=7"}'
```

On a qualified edge challenge, the harness opens one normal visible browser tab. It waits for the original approved destination to return a successful document. On a human prompt or after 12 seconds of waiting, it brings the same tab forward and asks the member to finish there. Press Ctrl-C to cancel. The browser has up to 150 seconds in total. The browser subprocess uses a temporary private profile. The harness observes navigation status and prompt presence only. Browser cookies, storage, and challenge answers stay in the browser. The browser can navigate normally, but the harness treats a cross-origin document or a closed tab as unresolved.

For integrations, set `challengeHandoff: true` on an eligible read. The optional `handoff` carries a one-use ID, an allowlisted HTTPS URL derived from the failed GET, and its lifetime. When that same tab has returned successfully, call `finish_forum_read_handoff` with `handoffId` and `outcome: "returned"`. Use `"cancelled"` to discard the attempt when the browser journey stops early. Finish accepts no account override, target, read arguments, browser credential, or key. An already consumed, expired, or unknown ID returns `handoff_unavailable` with no requests. The installed browser harness keeps the ID out of its printed results.

A browser return is a signal only. The MCP verifies the same original Node Fetch transport, the original forum session and unchanged cookie values, and the original numeric UID. The probe is read-only and can perform a native identity read if the structured status is inconclusive. The probe never starts a login, imports cookies or adopts a browser session. An unresolved identity or continuity makes zero target retries. Recovery requires expected data from the original read. A second challenge is terminal. Search submissions, notice acknowledgements and other effects are outside the participating set.

Notice retries keep the original `since` and page budget. The browser opens the challenged `notify` request, including a continuation when applicable. When a continuation failed, previously accepted response bodies re-initialize the read-only scanner in memory, and the original transport resumes at the exact failed cursor. A prefix larger than 2 MiB leaves the challenge unresolved. It never opens the native notices page. The notice scan supplies the effective resume policy independently of the caller's initial policy. When composing with quiet polling, pass `policy: resumePolicy ?? policy` to the SDK. A quiet challenge resumes strictly quiet and a challenge on the regular fallback resumes regular. The configured browser and original Node cookie jars are distinct. A deployment that clears only the browser's challenge can still challenge the original Node read, which the harness reports as unresolved.

## Installed replay

Run from a clean checkout with Node 26, npm, Git, OpenSSL, a visible desktop session and Chromium. Use an npm cache populated from the lockfile for completely offline installation.

```sh
npm ci --engine-strict --ignore-scripts --no-audit --no-fund
npm run check
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive="$candidate/tsdm-mcp-0.2.0.tgz"
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund --save-exact "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" \
  node tests/e2e/replay-53.mts "$archive"
```

The fictional HTTPS site gives visible Chromium its own first-party verification page. Automatic completion follows that page's script. The prompt path activates the original tab and the replay's synthetic operator signal clicks the fixture checkbox on that tab. To exercise a real operator, set `TSDM_TEST_HUMAN_OPERATOR=1` and click **Complete the fictional first-party check** in the tab when the checkbox appears. The synthetic operator signal is disabled in this mode. With the quiet-polling changes installed, set `TSDM_TEST_QUIET_HANDOFF=1` to exercise the strict quiet route in the notice case.

Keep the archive and `artifacts/ticket-53.json`. The report identifies the harness, archive and fixtures. It distinguishes browser requests, identity probes, target retries, deliberately attempted writes and unread state. The first-party fixture can release a challenge on the original fictional session server-side after the visible browser completes. The replay exercises the actual browser and original transport against that fixture, including browser completion that leaves the original transport challenged.

The failure matrix covers a stalled check, cancellation, an off-origin document, a different or unverified UID, a new same-UID session, changed cookie values, a second challenge, wrong returned data, native fallback after a failed retry, repeated handles and effectful calls. It checks same-tab identity, original route, exact retry counts and zero retry of the deliberate writes.
