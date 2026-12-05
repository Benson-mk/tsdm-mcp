# Strict TypeScript accounts and sign-in milestone

The account pool, harness approvals and browser session export are read as unknown JSON and checked at their existing validation boundaries. A harness with no approvals can still start without a pool. Only approved account entries must be usable at startup. Saved purchase caps are re-read when needed, and conflicting aliases for one UID still stop a purchase.

The account transport uses the pinned SDK request and response types. It binds the cookie jar to its HTTPS origin and session identity. A fresh UID check gates activity. Wrong-UID and interrupted sign-in paths preserve the distinction between an attempted sign-in and verified identity. The browser handoff remains in its owner-only directory and is cleared after successful adoption. Cooldown parsing narrows the forum response before using any retry value, and the same deadline blocks ordinary recovery and account work.

## Reproduce the checks

Use Node.js 26 and the locked dependencies. Run `npm run check` and `npm run check:generated`. Run `npm run test:e2e`, `node tests/e2e/replay-18.mts`, and `node tests/e2e/replay-19.mts` for checkout stdio. Follow the [release procedure](releases.md) to pack with scripts disabled and rerun against the installed launcher in an empty offline installation. Retain `artifacts/ticket-17.json`, `artifacts/ticket-18.json`, `artifacts/ticket-19.json`, and `artifacts/v1-qualification.json` with the archive outside the payload.

Replay 17 exercises approval and exact UID verification. Replay 18 exercises both startup orders, simultaneous work and continued service after the peer exits. Replay 19 records ordinary and browser recovery, native fallback, HTTP and JSON cooldowns, lost responses and the absence of automatic resubmission. Its privacy gate retains only approved fixture observations. The qualifier verifies hashes for the actual shared `.mts` sources and accepts mixed extensions for the remaining consumers.

Server entry points keep their `.mjs` specifiers and committed compiler output. The shared fixture and harness use native `.mts` in checkout, so legacy replay imports and explicit hash keys must move together with a shared path change. The harness records its expected safe projection only after comparing both the actual detailed result and its text representation.
