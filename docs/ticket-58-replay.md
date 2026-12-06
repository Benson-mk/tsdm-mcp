# Publish and award a bounty (#58)

## Observable failures specified before implementation

- A review must show the exact reward, served credit denomination, minimum, maximum, tax, tax charge and total. Missing denomination, unsupported editor, out-of-range reward or insufficient funds dispatch nothing. An undisclosed maximum stays open-ended when the forum encodes it as zero.
- Missing confirmation, a different account or forum session, a changed board, reward, post or draft, a stale review, and a tax-only or other change in served terms dispatch no effect.
- The opening post and published reward must be observed under the exact returned identity. Unverified readback or a lost response yields an uncertain outcome without an automatic repeat. Explicit refusal, moderation and browser handoff are distinct.
- The award must target an advertised exact reply on the reviewed bounty. The opening post and unoffered replies are ineligible. A later exact read must establish the awarded reply. A lost award receipt can be investigated independently without repeating it.
- Competing calls must enter the shared credit lock before dispatch. A previously reviewed duplicate must go stale after the first dispatch, including on refusal. A confirmed attempt makes at most one effect request. A foreign or unexpected effectful route, including an effectful GET, cannot bypass the guard.
- Use the installed stdio seam against a fictional HTTPS forum. Record safe counts, structured outcome projections and simulated reward and award state. Preserve the existing purchase caps and keep task history in the harness.

## Installed tool contract

| Tool | Inputs and behavior |
| --- | --- |
| `review_forum_bounty` | Select `account` and provide `choices`. For `operation: "publish"`, supply `boardId`, `subject`, `message`, positive integer `reward`, and optional `categoryId`. For `operation: "award"`, supply `boardId`, `threadId`, exact reply `postId`, and optional `page`. IDs are positive decimal strings. |
| `confirm_forum_bounty` | Pass the same `account`, unchanged `choices`, the returned `reviewToken`, and `confirmed: true` after deliberate user approval. The forum editor or award offer is read again under the account credit lock before dispatch. |
| `inspect_forum_bounty` | Pass `account`, `boardId` and `threadId` for a fresh independent read of the verified reward, denomination, resolution and visible `bestPostId`. An unresolved bounty or a resolved bounty with a withheld winner has `bestPostId: null`; `resolved` distinguishes those states. |

A publication review returns the served minimum and maximum, credit ID, title and unit, available credits, tax rate, rounded tax charge and total. A served zero maximum is represented as `null`. The total follows the SDK’s reward plus `ceil(reward × tax rate)` rule. A review of an award returns the existing bounty amount and denomination; the operation selects the exact offered reply. Missing or unsupported terms hand off to the native forum.

A review expires after five minutes and belongs to the issuing process, acting account, current verified forum session, exact choices, terms and attempt generation. The harness keeps the review and draft. A restarted process or a changed choice, session, or term requires a fresh review. The shared credit coordinator retains a per-account publication generation for each board and an award generation for each thread. It advances the generation and records an uncertainty marker in one transaction before the effect. A dispatched attempt makes older reviews for that target stale, even if the forum refuses it.

`published` means the SDK identified the opening post and verified its reward and the MCP observed the same denomination. `awarded` means the acknowledgement was followed by an exact winner read. `acknowledged` means the forum supplied an affirmative award receipt and independent verification was unavailable. `moderation`, `refused`, `browser_handoff`, `stale_review` and `unknown` preserve the distinct states. A stale confirmation does not perform an effect. An unknown award can be inspected independently. A later award call on the same thread can settle the marker when the forum identifies the exact recorded reply; it returns `prior_award_verified` without another effect. An uncertain publication cannot be settled by reward, subject or balance alone. If the harness learns an exact thread ID, it can inspect that thread while further credit effects remain paused. A fresh review rechecks the most recently served terms. The forum can still change its state before it handles the submission.

## Reproduce the installed replay

From the matching source checkout with Node.js 26 and OpenSSL, run the following. To reuse a candidate archive, set `archive` to its absolute path and skip `npm pack`.

```sh
npm ci --engine-strict --ignore-scripts
npm run check:generated
candidate=$(mktemp -d)
consumer=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$candidate"
archive=$(find "$candidate" -name 'tsdm-mcp-*.tgz' -print)
npm install --prefix "$consumer" --offline --engine-strict --ignore-scripts --no-audit --no-fund "$archive"
TSDM_QUALIFICATION_LAUNCHER="$consumer/node_modules/.bin/tsdm-mcp" node tests/e2e/replay-58.mts "$archive"
```

The report at `artifacts/ticket-58.json` includes archive, installed SDK and fixture digests, compared outcomes, safe ordered requests, and fictional reward and winner state. Credentials, cookies, confirmation tokens and draft bodies stay out of the report.
