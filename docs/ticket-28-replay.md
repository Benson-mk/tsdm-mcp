# Assess a paid-thread purchase

Set a saved default in the selected account’s private pool entry with `"defaultPurchaseCap": 12`. Use a nonnegative integer in tsb. Change the value or remove the field to clear it. Save the complete owner-only JSON by atomic replacement. Approved harnesses read the setting when assessing the selected account, so a cap-only edit does not require a restart. The tool interface has no operation to edit this setting. Valid aliases for the same forum UID must agree on the saved default, including whether a default is present. Conflicting entries stop use of the saved default until the user reconciles the shared pool. An explicit one-time cap remains scoped to its own request.

Call `assess_paid_thread_purchase` with the approved account alias and exact `threadId`. If the member authorized a one-time cap for this target, pass `oneTimeCap`. It takes effect only for this call and may be higher or lower than the saved cap. The assessment checks existing access first. For locked content it reports the available quote, effective cap, and stop reason. `eligible` means the price and available spendable balance passed this assessment. The tool does not submit payments.

A paid-thread form supplies current terms when the SDK can prepare it. If the forum refuses preparation for insufficient funds, a qualified native payment-history header can establish the current configured purchase credit. The assessment combines that typed SDK observation with the exact opening post, current price, and A’s spendable wallet. The real no-buyers row remains unresolved under SDK v0.1.2. Structured history alone does not establish the same currency relationship. Bank savings and another member’s wallet are excluded.

## Replay

Run on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-28.mts
```

The replay drives two local MCP subprocesses through public stdio against a fictional HTTPS forum. It writes `artifacts/ticket-28.json` with the candidate and SDK revisions, fixture provenance, approvals, cap and wallet state, ordered operations and counts, and caller results. The exact shortfall uses A, thread 42, opening post 401, price 10 tsb, cap 10 tsb, wallet 3 tsb, and shortfall 7 tsb. A and B initially lack access. Earlier buyer C supplies the genuine native history row without acting in the replay. The trace observes zero payments, withdrawals, transfers, bank requests, and requests as B for A’s assessment.
