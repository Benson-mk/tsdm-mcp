# Recover a verified forum sign-in

Set `TSDM_SIGN_IN_DIR` in the harness’s MCP launch settings to the absolute path of an existing directory you own with permissions `0700`. Give each harness its own directory outside the checkout. The account pool and per-harness approvals remain the source of the expected UID and authority to use the account.

## Recover in a browser

1. When your harness reports `private_browser_sign_in` for A, open its configured private directory in a local file manager or terminal. Find the `sign-in-*` subdirectory whose `request.json` names A. The file contains the login URL and the expected name of the import file. Keep the file local.
2. Open that URL in your browser. Sign in as A and complete any prompts in the browser. Export the forum’s cookies from the signed-in browser context, including HTTP-only cookies. Use a browser cookie inspector or trusted local exporter. Create the JSON in the same `sign-in-*` directory with permissions `0600`, using a private temporary filename, then rename it to `session.json` when complete.
3. Ask the original harness to call `recover_sign_in` with `{"account":"A","method":"browser"}`. The server imports the file into a fresh jar and checks the UID served to that jar. A `verified` result permits a new explicit operation. If the import is invalid, stale, or belongs to another member, correct it in that same private directory. The server keeps the request open for a new import. An identity check that times out or hits a rate limit can be tried again on the candidate jar. Remove any extra exports and stale request folders locally after a restart.

The import is a JSON object with a `cookies` array. Use each forum cookie’s actual attributes. `expires` is Unix time in seconds, with `-1` or omission for a session cookie. `sameSite` is optional and accepts `Strict`, `Lax`, or `None`. A domain without a leading dot is treated as host-only. Use a leading dot for a browser cookie scoped to the parent domain as shown by the exporter.

```json
{
  "cookies": [
    {
      "name": "replace locally",
      "value": "replace locally",
      "domain": "forum.example.org",
      "path": "/",
      "secure": true,
      "httpOnly": true,
      "expires": -1
    }
  ]
}
```

An active request folder belongs to a running harness process. Browser links and cookie values stay off the MCP connection. The recovery tool accepts the account alias and method. Supplying a path, describing a completed step, or sending chat content cannot transfer browser credentials. A consumed export is removed from the folder, and a verified recovery closes the request. The imported jar lives in memory.

## Retry ordinary sign-in deliberately

Use `recover_sign_in` with `{"account":"A","method":"ordinary"}` after deciding to try again, for example after resolving a refusal privately. Recovery first checks the session. A confirmed guest can make one SDK login submission. A matching login receipt still requires a fresh UID check. If the response is lost, the MCP keeps the attempted jar for identity inspection. A later guest observation does not automatically resubmit the login. `rate_limited` reports `retryAfterSeconds`. Retry after that interval. If the forum omits a delay, the MCP allows 30 seconds before another request for that account in the same process.

Recovery verifies sign-in only. Start new work explicitly after verification. An authentication stop before a requested operation reports `dispatch: "not_dispatched"`. A wrong UID without a recovery directory returns guidance to configure an owner-only directory and deliberately recover. `session_interrupted` with `dispatch: "possible"` signals that a request may have reached the forum before sign-out was detected. A lost work response yields `outcome_unknown` with `dispatch: "possible"`. A lost login response can report `loginDispatch: "possible"` separately from the requested account operation.

## Replay #19 and the account regressions

Run on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && npm run test:e2e && node tests/e2e/replay-18.mts && node tests/e2e/replay-19.mts
```

The #19 replay uses the public stdio tools and a fictional HTTPS forum. Its browser-side client opens the private login URL, completes the fixture challenge, receives the forum’s actual session cookie and places the export in the configured directory like a local browser user. Cases cover verified sign-out and one-attempt ordinary recovery, status timeout and temporary errors, HTTP and structured cooldowns, lost login responses with and without usable cookies, challenge, refusal, wrong UID, and session expiration before and after work dispatch. It verifies H2 independently and checks zero recovery traffic for unapproved H3. A deliberate wrong-user cookie import is probed for identity and blocked before account work.

`artifacts/ticket-19.json` contains the separate #19 evidence with candidate and SDK versions, fixture hashes, reset states, ordered operations, zero counts, and safe caller results. Login URLs, credentials, session cookies, and raw subprocess diagnostics stay out of the report. The #17 and #18 reports remain separate.
