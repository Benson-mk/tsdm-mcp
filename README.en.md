# TSDM MCP

[简体中文](README.md)

TSDM MCP lets an MCP client or AI assistant use your approved accounts on the TSDM (天使动漫) forum. It runs locally over stdio and uses the [TSDM SDK](https://github.com/Benson-mk/tsdm-sdk).

## Tools

For account actions, select an approved account alias such as `A`. Use these tool names when calling MCP directly or as a reference when asking an assistant to act.

### Browsing and search

| Tool | What it does |
| --- | --- |
| `read_forum_board` | Browse a board’s topics or open a specific page of its listings. |
| `read_forum_thread` | Read a thread page or open an exact post permalink. |
| `search_forum` | Start a discussion search with a keyword or author and optional filters. A new search may consume forum quota or credits. |
| `continue_forum_search` | Continue through existing results with the same account. |
| `read_forum_member_activity` | List a member’s visible topics and replies, or the selected account’s own drafts. |
| `continue_forum_member_activity` | Continue a member activity listing using its returned position. |
| `read_forum_discovery` | Explore the homepage, guides, tags, rankings, statistics and trends. |
| `continue_forum_guide` | Open the next page of a guide using its returned position and the same account. |

See the [discovery tool contract](docs/ticket-55-replay.md) and the [member activity and filtered search contract](docs/ticket-56-replay.md).

### Favorites

| Tool | What it does |
| --- | --- |
| `save_forum_favorite` | Save a board or thread as a favorite. |
| `list_forum_favorites` | List a page of saved boards or threads. |
| `inspect_forum_favorite` | Check whether a specific board or thread is saved. |

### Friends and mentions

| Tool | What it does |
| --- | --- |
| `list_forum_friends` | Page through visible friends and offered friend groups. |
| `list_mention_suggestions` | Load mention suggestions for the selected account. |
| `search_mention_members` | Find a mention candidate by exact username or UID. |
| `list_incoming_friend_requests` | Find incoming requests in the selected account’s unread notices. |
| `review_friend_request` | Review the exact member, group, note and any cost disclosed by the forum. |
| `send_friend_request` | Send the reviewed request after explicit confirmation. |
| `approve_friend_request` | Approve the reviewed incoming request after explicit confirmation. |

See the [friendship tool contract and installed replay](docs/ticket-50-replay.md).

### Posting and replies

| Tool | What it does |
| --- | --- |
| `start_forum_thread` | Publish an ordinary thread on the selected board. |
| `reply_to_thread` | Post an ordinary reply in the selected thread. |
| `quote_forum_post` | Reply with a quote from the selected post. |
| `edit_own_forum_post` | Edit an opening post or reply authored by the selected account. |
| `review_forum_bounty` | Review a new bounty’s reward and costs, or an eligible best-answer reply. |
| `confirm_forum_bounty` | Publish or award the reviewed bounty after explicit confirmation. |
| `inspect_forum_bounty` | Read a bounty’s published reward and visible awarded reply. |

See the [bounty tool contract and installed replay](docs/ticket-58-replay.md).

Review and publish polls, vote on exact options, and inspect visible voters. See the [tool contract and installed replay](docs/ticket-57-replay.md).

Read visible ratings, moderation history, thread payments, warnings, and additional comments for an exact target with `read_forum_activity_history`. See the [tool contract and installed replay](docs/ticket-62-replay.md).

Review and publish both debate positions, authorize a vote for a side or eligible debater, inspect current vote state, or get the native editor for a side. See the [debate tool contract and installed replay](docs/ticket-60-replay.md).

### Notices and private messages

| Tool | What it does |
| --- | --- |
| `scan_unread_notices` | Read unread notices and leave their unread status intact. |
| `mark_unread_notices_read` | After confirmation, mark all unread notices for the account as read. |
| `list_private_conversations` | List one-to-one conversations while preserving their unread status. |
| `open_private_conversation` | Open the conversation with a specific member. The forum may mark its messages as read. |
| `send_private_message` | Send a message to a specific member after confirming the recipient and text. |

`scan_unread_notices` defaults to regular polling. Select `quiet-required` or `quiet-with-fallback` to opt in and inspect the returned `route`. Marking notices read requires separate confirmation. See the [quiet polling contract and replay](docs/ticket-54-replay.md).

### Check-ins and red packets

| Tool | What it does |
| --- | --- |
| `read_daily_attendance` | Check the account’s attendance status for the current forum day. |
| `check_in_daily` | Check in for the current forum day and read back the result. |
| `inspect_red_packet` | Inspect a daily packet, a thread packet, or the account’s award record. |
| `claim_red_packet` | Claim an eligible daily packet, thread packet, or award packet from a supplied link. |

### Purchases and attachments

| Tool | What it does |
| --- | --- |
| `assess_paid_thread_purchase` | Check access and purchase terms for a paid thread, including the current quote and spendable balance. |
| `buy_paid_thread` | Buy the selected thread within the authorized 天使币 cap and verify access to its opening post. |
| `inspect_seller_attachment_access` | Check access or view the seller’s offer for a specific attachment. |
| `buy_seller_attachment` | After confirmation, buy access to the selected attachment within the authorized 天使币 cap. |
| `deliver_forum_attachment` | Retrieve a specific accessible attachment. For external downloads, hand off the destination or the source post according to the [client configuration](docs/ticket-31-replay.md). |

Purchases check the current quote, spendable 天使币 (`tsb`), and the authorized cap. Set `oneTimeCap` for a specific purchase or `defaultPurchaseCap` in the account configuration for a per-purchase default. Attachment retrieval stops at unquoted download charges.

### Accounts and sign-in

| Tool | What it does |
| --- | --- |
| `list_approved_accounts` | List the account aliases and forum UIDs approved for this client. |
| `read_spendable_balance` | Read the spendable 天使币 balance for the selected account. |
| `recover_sign_in` | Attempt ordinary sign-in or import a local browser session on request, then verify the account UID. |

## Install and configure

Use Node.js 26.x on a POSIX system.

- **Run from source.** Run `npm ci --engine-strict --ignore-scripts` from the source checkout. If you edit TypeScript, regenerate the server’s JavaScript with `npm run build`.
- **Install a published version.** Run `npm init -y` in a dedicated local directory, then run the `npm install` command from its [GitHub Release](https://github.com/Benson-mk/tsdm-mcp/releases). The release tarball includes the locked dependencies and installs `node_modules/.bin/tsdm-mcp`.

See [CI and releases](docs/releases.md) to build and qualify a local archive.

1. Create these two JSON files in a private directory outside the checkout. Run `chmod 600 accounts.json approvals.json` and fill in the account details in a local editor.

   **`accounts.json`**

   ```json
   {
     "origin": "https://forum.example.org",
     "accounts": {
       "A": {
         "uid": "101",
         "loginField": "username",
         "identifier": "fill in locally",
         "password": "fill in locally"
       }
     }
   }
   ```

   Use the forum’s HTTPS origin without a path or trailing slash. Enter the numeric member UID as a string. `loginField` accepts `username`, `email`, or `uid`. If the account uses a security question, add a `question` object to the account with string fields `id` (`"1"` to `"7"`) and `answer`.

   **`approvals.json`**

   ```json
   { "accounts": ["A"] }
   ```

2. Add a stdio MCP server in your client. To run from source, set the command to the absolute path to the Node executable and pass the absolute path to this checkout’s `src/stdio.mjs` as its argument. For a release tarball, set the command to the absolute path to `node_modules/.bin/tsdm-mcp` and make Node.js 26 available on the client’s `PATH`. Set these environment variables for the server process.

   | Variable | Value |
   | --- | --- |
   | `TSDM_ACCOUNT_POOL` | Absolute path to `accounts.json`. |
   | `TSDM_HARNESS_APPROVALS` | Absolute path to this client’s `approvals.json`. |
   | `TSDM_SIGN_IN_DIR` | Optional absolute path to a private `0700` directory for [browser sign-in recovery](docs/ticket-19-replay.md). |

3. Restart the client’s MCP server and call `list_approved_accounts` to check the list. An empty or omitted approval list returns no accounts. Multiple clients can share the account pool while keeping separate approval files and forum sessions. See [the shared-pool setup](docs/ticket-18-replay.md).

## Testing

With dependencies installed and Git and OpenSSL available, run `npm run test:e2e` to verify basic account operations against a local fictional forum. See the [v1 qualification guide](docs/v1-qualification.md) for the full end-to-end replay and its report.
