# Check in once across competing harnesses (#26)

`check_in_daily` requires an explicitly selected approved `account`. It takes an optional `feeling` (default `kx`) and `message` (default empty). `read_daily_attendance` makes a fresh inspection for that account. Check-in acts only on attendance. Credit amounts are omitted when the attendance response does not establish them.

`checked-in` combines a forum acknowledgement with observed attendance. `already-checked` is a prior attendance observation. `attendance-observed` describes current attendance after a lost result or a later reconciliation. `unknown` preserves an unresolved outcome. A closed check-in window returns `closed`.

## Shared coordination

The default credit-effect state directory is `$HOME/.tsdm-mcp/effects`. Start every harness for the same forum using the same directory. To choose a different shared location, set `TSDM_EFFECT_DIR` to an absolute, user-owned path with mode `0700`. The MCP creates the directory if needed. The account key uses the canonical forum origin and numeric UID. Independent accounts have independent locks.

The coordinator holds the account lock from verification through readback. It commits minimal effect metadata before a possible submission. Process exit releases the local lock. A pending record still blocks another credit effect for that account until a supported observation establishes a safe resolution. Reconciliation returns that observation to the caller without starting another effect in the same call. For check-in, the observation must establish attendance for the recorded forum day.

Existing pending records use the same SQLite slot and payload fields. A record whose payload cannot be read leaves the account paused with `coordination_unavailable`.

## Replay

Run from a clean checkout with Node.js 26.x on POSIX, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-26.mts
```

The replay launches two independent MCPs against a fictional HTTPS forum and controls when the server finishes handling a check-in. It kills the original MCP while the forum is still processing the POST, restarts it, observes no automatic credit requests, and verifies that a competing harness waits for affirmative attendance evidence before the pending record clears. Account B also makes independent progress while A is held. `artifacts/ticket-26.json` records fixture state, ordered requests and counts, caller observations, and the hashes of the replay and its fixtures. It also checks that a valid legacy attendance marker reconciles and a malformed marker blocks submission.
