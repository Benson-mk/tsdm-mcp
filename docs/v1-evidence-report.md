# Reviewing the v1 MCP release evidence

Use this worksheet to compare what the fictional forum observed with what the requesting harness received. The [qualification checklist](https://github.com/Benson-mk/tsdm-mcp/issues/15#issuecomment-7400088484) lists the required cases. Apply the [v1 spending policy](https://github.com/Benson-mk/tsdm-mcp/issues/6#issuecomment-7242407384) and the [v1 task history and recovery policy](https://github.com/Benson-mk/tsdm-mcp/issues/14#issuecomment-7344321007) when interpreting the results. The worksheet is blank and the report format is open.

## Reproduce the run

Run `npm run qualify:v1` from a clean checkout. See the [qualification command](v1-qualification.md) for prerequisites and the generated report.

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

For the shortfall case, compare the price, spendable balance and shortfall returned to the harness with the fixture values for the selected buyer. Count payment, withdrawal, transfer and other-buyer requests within that invocation. Each count must be zero. Record the separately authorized purchase as the new buyer under its own request so its forum activity can be attributed correctly.

## What may leave the fixture

Use fictional IDs and safe operation labels. For a controlled attachment, compare the expected byte count and digest with those of the bytes received **by the requesting harness**. For a signed URL, check whether that harness alone received the intact value (or received the safe fallback); record the comparison and the MCP's external-fetch count, never the URL. Neither an upstream response nor a link alone proves delivery.

Keep real account details, passwords, cookies, PM bodies, signed URLs and other private links out of the report, logs and failure output. These observations are for the controlled qualification run; they do not require the MCP to journal agents' production work. Passing the cases establishes behavior against the named fixtures, not compatibility with the live forum.
