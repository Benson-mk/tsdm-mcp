# Claim eligible red packets (#27)

`claim_red_packet` takes an explicitly selected approved `account` and `path`. Use `daily` for the current homepage offer, `thread` with `threadId` for an eligible thread packet, or `award` with `threadId` and the exact user-supplied `awardURL`. For a password-gated thread packet, pass the `password` supplied for that packet. `inspect_red_packet` takes the same account and path, plus the thread ID for thread or award records.

`claimed` reports a new acknowledgement. `already-claimed` identifies a prior share. `claim-observed` identifies a currently visible share or record, with attribution to the original attempt unresolved. A missing homepage offer returns `unavailable`. A reply gate returns `ineligible` with `reply_required`. An award page can arrive while the claim remains `unknown`. Amount and credit type appear together when both are established.

Claims use the same account-wide coordinator as check-in. An unresolved effect can pause other credit effects for that account. The thread packet can reconcile from an exact stored share. For an award, the details table identifies a member and thread, while a claim requires the supplied link. An observation scoped only to the thread leaves the exact award attempt unresolved.

## Replay

Run from a clean checkout with Node.js 26.x on POSIX, npm, Git, and OpenSSL.

```sh
npm ci --engine-strict && node tests/e2e/replay-27.mts
```

The replay drives independently launched harnesses against the fictional forum over the public stdio interface. It records the competing daily claims, reply gate, lost thread acknowledgement, current share and an explicit retry with zero submissions after restart, independent B state, and unknown award arrival. `artifacts/ticket-27.json` contains ordered forum requests and zero counts for implicit replies and check-ins, and the hashes of the replay and its fixtures. It carries neither the award URL nor a packet password.
