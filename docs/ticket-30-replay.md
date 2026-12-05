# Buy a seller-priced attachment

Call `buy_seller_attachment` with the selected approved `account`, exact `threadId` and `attachmentId`, and `confirm: true` after the member authorizes that purchase. Include `oneTimeCap` only when the member supplied one for that request. The server uses the [saved cap policy](ticket-28-replay.md) and the same shared per-account effect coordination as daily attendance. Configure a common `TSDM_EFFECT_DIR` for independent harnesses using the same pool.

The SDK checks access first and reads the exact seller offer. If the quote fits the cap and the selected account’s spendable 天使币, the SDK rechecks access and current terms and submits at most once. The caller gets the forum’s acknowledgement, the independent access result, and debit evidence as separate fields. In SDK v0.1.2, acknowledgement and verified access leave the actual debit `unverified`. The seller purchase makes no download request.

Use `inspect_seller_attachment_access` with the original account and exact target after an uncertain payment. Its fresh, read-only result establishes current access. A lost payment response remains ambiguous even if access was verified. Recovery never repeats payment. If a pending purchase survived a process interruption, a guarded credit request can reconcile that original target by checking its access. Its result concerns the pending target, and a different requested purchase requires a new deliberate call.

Edit `src/seller-attachment-tools.mts` when changing the tool implementation and regenerate its checked-in `src/seller-attachment-tools.mjs` with `npm run build`. Run `npm run check` for strict checking of both the seller flow and native replay, and `npm run check:generated` to verify the server output. The launcher and the installed package both use the JavaScript file. Node.js 26 runs the fictional seller fixture and its replay directly from `.mts`.

## Replay

Run from a clean checkout on a POSIX system with Node.js 26.x, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict --ignore-scripts
node tests/e2e/replay-30.mts
```

The public stdio replay launches two harnesses sharing the same fictional account pool and credit coordination directory. It holds the first payment at the forum while the second harness requests the same attachment, then verifies one submission and existing access for the second caller. It also exercises existing access, unknown or unacceptable terms, a changed offer, insufficient spendable balance, H2’s independent saved cap, and a repeat purchase and independent inspection after a lost response and restart. The repeat purchase must report existing access and make zero payment requests. The fixture ledger records the debit separately from the caller’s `unverified` debit evidence. `artifacts/ticket-30.json` records safe fixture state, ordered operations, counts, caller results, and SHA-256 hashes of the replay and its fixtures. To exercise the installed launcher, pass a packed candidate to `npm run qualify:v1 -- /absolute/path/to/tsdm-mcp-0.1.0.tgz`. Signed URLs and form controls stay private.
