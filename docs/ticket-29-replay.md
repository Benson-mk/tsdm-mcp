# Replay paid-thread purchases

From the repository root with Node 26 and OpenSSL installed:

```sh
npm ci --engine-strict --ignore-scripts
node tests/e2e/replay-29.mts
```

The replay drives `buy_paid_thread`, `assess_paid_thread_purchase` and `check_in_daily` through independent public stdio clients and an isolated fictional HTTPS forum. It writes `artifacts/ticket-29.json` and exits nonzero for mismatched requests, caller results or fixture state. Temporary credentials, logins, form tokens and database files stay in the fixture and are removed on exit.

The trace covers cap equality, a changed preflight, a queued buyer, a saved default on another target, the same-thread A-to-B shortfall journey, same-account purchase and check-in ordering with B progressing, and restart after a lost payment response with and without visible opening-post access. The stored debit in fixture state is the forum's observation. A null `actualDebitTsb` in the caller result reflects the evidence returned to the harness. Restart alone makes zero credit requests. A deliberate call after restart only checks access when the exact purchase remains unresolved.
