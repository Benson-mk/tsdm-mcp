# TSDM MCP

TSDM MCP is a local stdio MCP server. It lists the forum accounts approved for the launching harness and reads the spendable 天使币 (tsb) for an explicitly selected account.

## Install and configure

Use Node.js 26.x on a POSIX system. From the checkout, run `npm ci --engine-strict` to install the locked dependencies, including the TSDM SDK v0.1.2 release archive.

Create two JSON files outside the checkout in a directory accessible only to you. Use `umask 077` when creating them and `chmod 600` on both files. Open the account pool in a local editor and replace the example origin, UID, and login details there. The password belongs in this private file. The MCP tools accept an account alias as their only account-selection input.

```json
{
  "origin": "https://forum.example.org",
  "accounts": {
    "A": {
      "uid": "101",
      "loginField": "username",
      "identifier": "replace in local editor",
      "password": "replace in local editor"
    }
  }
}
```

Set `origin` to the forum’s canonical HTTPS origin without a trailing slash or path. Supply the expected positive member UID as a decimal string. The SDK also accepts `email` or `uid` as the `loginField`. If the account has a security question, add `"question": { "id": "2", "answer": "replace in local editor" }` to that account with the configured question ID and answer.

Create one approval file for each harness that should have access. The file contains account aliases from the pool.

```json
{ "accounts": ["A"] }
```

In the harness’s local MCP configuration, set the command to the absolute path to Node and pass the absolute path to `src/stdio.mjs` as its argument. Set these variables for the server process.

| Variable | Value |
| --- | --- |
| `TSDM_ACCOUNT_POOL` | Absolute path to the private account-pool JSON file |
| `TSDM_HARNESS_APPROVALS` | Absolute path to the approval JSON file for this harness |
| `TSDM_SIGN_IN_DIR` | Optional absolute path to this harness’s owner-only [browser recovery directory](docs/ticket-19-replay.md) |

A launch with no approval file configured, or with an empty `accounts` array, has no approved accounts. Configuration is loaded at startup. Restart the harness’s MCP process after changing it. The files and the harness’s launch settings are controlled by the same local user.

To use the pool from two harnesses, point both at the same account-pool file and give each its own approval file. Each harness starts its own stdio process and keeps separate forum sessions. Either can start first or close while the other is working. See the [shared-pool replay](docs/ticket-18-replay.md).

## MCP tools

| Tool | Input | Result |
| --- | --- | --- |
| `list_approved_accounts` | `{}` | `{ "accounts": [{ "account": "A", "uid": "101" }] }` for a harness approved for A |
| `recover_sign_in` | `{ "account": "A", "method": "browser" }` or `{ "account": "A", "method": "ordinary" }` | Status of the deliberate recovery. A verified result identifies A’s UID. |
| `read_spendable_balance` | `{ "account": "A" }` | `status`, `account`, `uid`, `amount`, `creditType` (`tsb`) and `creditName` (`天使币`) |

Every balance read starts with a fresh SDK identity check. On confirmed sign-out the server can try one ordinary sign-in with the configured credentials and then check the new session’s UID. Forum cookies stay in an in-memory jar scoped to that account and process. On a missing selection, missing approval, unverified identity, wrong account, required sign-in attention, or unavailable credit balance, the tool returns an MCP error result with a status and no amount. When A needs interactive attention, follow the [private sign-in steps](docs/ticket-19-replay.md) and then start any new forum work explicitly.

## Replay ticket #17

Run this from a clean checkout with Node.js 26.x, npm, Git, and OpenSSL available.

```sh
npm ci --engine-strict && npm run test:e2e
```

The replay creates temporary credentials and a TLS certificate for a fictional HTTPS forum listening on `127.0.0.1`. It launches two independent harness clients over stdio with explicit fixture configuration. It writes `artifacts/ticket-17.json` with the candidate and SDK revisions, fixture source hash and starting state, expected and observed ordered requests and counts, and the result received by the original caller. Raw HTTP and stdio traffic, private configuration values, and TLS keys stay out of the artifact. A failed case exits with a nonzero status.
