# Strict TypeScript paid-thread milestone

The paid-thread assessment, purchase and shared purchase policy consume the public declarations of the pinned SDK. Assessment retains the exact opening post, fresh quote, cap and verified spendable balance. Only an eligible assessment carries the SDK purchase form that the buy flow compares with fresh preflight. The existing per-account credit-effect coordinator still serializes writes and persists the marker before a possible submission. Seller-priced attachments continue to call the same purchase-policy exports.

An SDK-confirmed purchase carries `paymentAcknowledgement: "confirmed"` and verified opening access. The fixture case that sends `thread_pay_succeed`, drops the SDK's readback, and reveals access on a later read expects one payment request and reports `paymentAcknowledgement: "unknown"`, `verifiedAccess: true` and `actualDebitTsb: null`. Fixture debit records describe the fictional forum's ledger and are separate from what the harness can establish.

## Reproduce the checks

Use Node.js 26 and an npm cache containing the locked dependencies. From a clean checkout run the release procedure to pack with scripts disabled and qualify the archive in an empty offline installation. To exercise the two drivers through the checkout launcher, run `node tests/e2e/replay-28.mts` and `node tests/e2e/replay-29.mts` after `npm ci --engine-strict --ignore-scripts`. The qualifier retains the installed reports as `artifacts/ticket-28.json`, `artifacts/ticket-29.json`, and the aggregate `artifacts/v1-qualification.json`. Keep the archive and reports outside the payload. Check the revision and fixture hashes in the replay reports and the archive digest in the aggregate report.

Replays 28–29 keep the existing cases for changed terms, saved and one-time caps, shortfall, cross-harness coordination and restart. The TypeScript drivers execute directly on Node.js 26, so the recorded hashes are for the authored files that ran. A replay or fixture stem must have exactly one `.mjs` or `.mts` source. The qualifier rejects ambiguous filenames and stale hash keys. Shared JavaScript fixture and harness boundaries carry JSDoc contracts while their implementations await migration.

Server TypeScript still emits committed `.mjs` to preserve both launch commands. The generic build discovers `.mts` under `src/`, copies each matching compiler output, and checks its byte equality before packing. This keeps generated server files in Git, with no per-module build list. The tarball excludes TypeScript sources, the compiler and test evidence.
