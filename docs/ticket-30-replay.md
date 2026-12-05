# Buy a seller-priced attachment

Call `buy_seller_attachment` with the selected approved `account`, exact `threadId` and `attachmentId`, and `confirm: true` after the member authorizes that purchase. Include `oneTimeCap` only when the member supplied one for that request. The server uses the [saved cap policy](ticket-28-replay.md) and the same shared per-account effect coordination as daily attendance. Configure a common `TSDM_EFFECT_DIR` for independent harnesses using the same pool.

The SDK checks access first and reads the exact seller offer. If the quote fits the cap and the selected account’s spendable 天使币, the SDK rechecks access and current terms and submits at most once. The caller gets the forum’s acknowledgement, the independent access result, and debit evidence as separate fields. In SDK v0.1.2, acknowledgement and verified access leave the actual debit `unverified`. The seller purchase makes no download request.

Use `inspect_seller_attachment_access` with the original account and exact target after an uncertain payment. Its fresh, read-only result establishes current access. A lost payment response remains ambiguous even if access was verified. Recovery never repeats payment. If a pending purchase survived a process interruption, a guarded credit request can reconcile that original target by checking its access. Its result concerns the pending target, and a different requested purchase requires a new deliberate call.

## Replay

Run from a clean checkout on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-30.mjs
```

The public stdio replay launches two harnesses sharing the same fictional account pool and credit coordination directory. It holds the first payment at the forum while the second harness requests the same attachment, then verifies one submission and existing access for the second caller. It also exercises existing access, unknown or unacceptable terms, a changed offer, insufficient spendable balance, H2’s independent saved cap, and inspection after a lost response and restart. `artifacts/ticket-30.json` records safe fixture state, ordered operations, counts, and caller results. Signed URLs and form controls stay private.
