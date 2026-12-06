# Run the v1 qualification replay

From a clean checkout with Node 26, npm, Git and OpenSSL, run:

```sh
npm run qualify:v1
```

The command installs the lockfile with `npm ci`, checks the checkout’s generated JavaScript against fresh compiler output, checks the installed SDK against the pinned SDK 0.2.0 release and runs the candidate's stdio MCP against fictional HTTPS forums on loopback. No forum accounts or credentials are needed. npm needs access to the pinned dependencies or a populated cache. For an offline replay, set `npm_config_offline=true` and point `npm_config_cache` at that cache.

To qualify the actual distribution, run `npm run qualify:v1 -- /absolute/path/to/tsdm-mcp-<version>.tgz` from the clean candidate checkout. This installs the tarball offline in an empty npm project, compares its server `.mjs` inventory and bytes with the checkout, drives the installed `tsdm-mcp` launcher and records the archive SHA-256 in the report. CI uses this mode. See [CI and releases](releases.md) for packing and publication.

Node.js 26 runs the `.mts` replays and fixtures directly from the checkout. The report hashes the drivers, fixtures and shared helpers it actually exercised. `npm run check` checks every first-party TypeScript input in `src/`, `tests/`, and `scripts/` under strict settings. The checkout launcher and installed command both use the same generated `.mjs` runtime.

Review `artifacts/v1-qualification.json` using the [evidence worksheet](v1-evidence-report.md). The report identifies the commit and tree, installed SDK, fixture and replay hashes, and fictional reset state. The SDK identity includes the resolved release URL, lockfile integrity, release archive SHA-256 and installed package SHA-256. To reproduce the package digest from the published SDK tarball, extract it, sort the files by their relative paths under `package/` using `/` separators, then SHA-256 the UTF-8 `JSON.stringify` output of the array of `[relative path, file SHA-256]` pairs. Each required case lists safe inputs, the fault point where applicable, expected and observed request order and counts, caller results, and the verdict. Replays record state through ordered forum observations and, where the fixture maintains a separate ledger, state snapshots. Cases that share a fixture retain their chronological order in the ticket evidence.

The command starts from an unqualified report and exits nonzero for a dirty checkout, unavailable dependencies, missing or duplicate evidence, invalid observations or unsafe output. A static inventory requires every replay case, including both launch orders and both types of #18 balance overlap. The runner compares expected and observed evidence and checks that each replay supplies exactly its required cases. It also checks the release-critical interruption, shortfall, account ordering, payment and delivery observations across the replays. For credit contention, the fixture holds the first operation until the second requester observes SQLite lock contention through MCP progress. The process captures and discards raw child diagnostics. Private replay producers check their projection before writing it and retain a minimal failure envelope if unsafe values are detected. The report includes safe failure labels and keeps unavailable observations distinct from measured zero counts.

The combined seller case uses one H1 session to buy attachment 511 on thread 84, then request delivery from exact post 841. The seller tool's acknowledgement, access and debit fields are separate from the delivery result. H1 compares the received byte count and SHA-256 with the controlled binary file. The report includes that comparison and the forum's payment ledger without the file bytes or signed download link.

Two cases distinguish forum wire facts from SDK v0.1.2 observations. A paid thread can return a valid `thread_pay_succeed` response and lose the SDK’s own readback. The SDK then returns `uncertain`. Later verified access leaves the payment acknowledgement unknown and the debit unverified. A seller offer labeled `8 威望` in the fixture produces no typed amount or denomination in this SDK release. The tool reports `terms: "unestablished"`, `quote: null`, and zero payments.

A qualified result covers only the reported candidate and fixtures. The worksheet and ticket replays link the supporting SDK evidence.

## Verify the source inventory

Revision `d460561` contains the 58 original JavaScript programs, including 22 server modules, 35 test and qualification modules, and one release script. Each maps to the `.mts` file at the same path stem. The three additions are `scripts/runtime-files.mts`, `tests/e2e/authoring-replay-types.mts`, and `tests/e2e/qualification-schema.mts`.

Use `git ls-tree -r --name-only d460561` for the original paths, `git ls-files` for the current tracked paths, and `node node_modules/typescript/bin/tsc --listFilesOnly` for the compiler’s inputs. Compare the first-party inputs with the tracked TypeScript files. The only tracked JavaScript should be the 22 generated server modules checked by `npm run check:generated`.

## Validate qualification failures

`npm run check` covers the TypeScript qualifier, schemas, case inventory and evidence writer. The qualifier loads the schemas after installing the lockfile, so it starts from a checkout without dependencies. The qualifier checks each replay's identity against the clean checkout and verifies hashes against the bytes read before the suite and after the replay. Each replay or fixture name resolves to exactly one `.mts` or `.mjs` file. A missing or ambiguous name fails qualification. The qualifier runs `npm run check:generated:server` to verify the generated server for mixed replay checkouts. For repository and CI verification, run `npm run check` and `npm run check:generated` before qualification to check the full TypeScript and JavaScript inventory. Every required case must appear exactly once. A malformed observation or absent critical fact fails the case even if the replay reported success.

The producer checks the serialized report before writing it. The qualifier screens evidence keys and values, including private paths and non-public URLs, and replaces a report rejected by the privacy or child-output checks with a minimal failure record. Child diagnostics stay inside the supervising process. To rehearse failures, use a disposable clean commit that omits one replay case, repeats another, or injects fictional private data after the source writer. Run the normal packed qualification command. Check for an unqualified verdict, the expected `missing` or `duplicate` case status, and a minimal replacement report after a privacy failure. Retain the sanitized outcome and digests outside the archive.
