# Reviewing the v1 MCP release evidence

This is a blank worksheet, not a qualification result or a required file format. Use the cases in [Define the repeatable end-to-end evidence required for v1](https://github.com/Benson-mk/tsdm-mcp/issues/15#issuecomment-7400088484) as the checklist. The question for each case is: **what did the fictional forum observe, and what could the requesting harness actually know?**

## Reproduce the run

- Identify the MCP candidate, SDK release and fixture revision(s). Give the single command a reviewer can run from a clean checkout without real credentials.
- Describe the reset state: fictional accounts, harness approvals, balances, caps, access and prior claims relevant to the cases. Identify which harnesses launched independently on the same machine.
- List a result for every required case. A missing, skipped, failed, unverifiable or privacy-unsafe case means **not qualified**. SDK-only results can be supporting references, not passing MCP cases.

## Record each case

| Field | What to record |
| --- | --- |
| Intent and starting state | Case ID, requesting harness, selected account and exact fixture target. Include relevant authority, e.g. a one-time cap of 12 tsb, without including private payloads. |
| Action and interruption | The harness request; any competing request; the point at which a response is dropped, a process stops, or a new one starts. Use observable milestones so the reviewer can repeat the ordering. |
| Expected evidence | Before comparing results, state the expected forum requests, state changes and harness outcome. Include forbidden requests and which count must be zero. |
| Observed at the forum | Ordered operation labels, fictional account/target, request counts and relevant state before and after. Distinguish a read from a submission. Do not copy raw HTTP bodies or headers. |
| Observed at the harness | What the original caller received, including no receipt. Distinguish an access check from a verified debit, a link from received bytes, and current state from proof of a prior attempt. |
| Verdict | Pass, fail, or not run, with the observations behind the verdict. A missing observation is not an observed zero. |

For example, the expected trace of an interrupted reply is: **forum accepts one submission → MCP stops before the harness receives the acknowledgement → restart → zero automatic resends**. The harness has no receipt and the outcome of its send is unknown to it. Finding the post later does not recover that receipt. This is an expectation to compare against a future run, not a recorded observation.

## What may leave the fixture

Use fictional IDs and safe operation labels. For a controlled attachment, compare the expected byte count and digest with those of the bytes received **by the requesting harness**. For a signed URL, check whether that harness alone received the intact value (or received the safe fallback); record the comparison and the MCP's external-fetch count, never the URL. Neither an upstream response nor a link alone proves delivery.

Keep real account details, passwords, cookies, PM bodies, signed URLs and other private links out of the report, logs and failure output. These observations are for the controlled qualification run; they do not require the MCP to journal agents' production work. Passing the cases establishes behavior against the named fixtures, not compatibility with the live forum.
