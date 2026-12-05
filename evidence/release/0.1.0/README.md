# TSDM MCP 0.1.0 qualification

The qualified archive is `tsdm-mcp-0.1.0.tgz`, 4,954,821 bytes.

SHA-256: `2bdc82120421326d7e39e65210317881f38c17944182fc4006081bb091e6b5dc`

The [release preview](https://github.com/Benson-mk/tsdm-mcp/actions/runs/47550144023) built source commit `1fc4aad56dc8bcf2a76f0b3ca4e71e0736112f59` on Ubuntu 24.04 with Node.js 26.13.1 and npm 11.20.0. The archive and report hashes matched the preview manifest. The installed TSDM SDK was v0.1.2, with bundle SHA-256 `fc570ead091a87681b85be766a2ba483500d8d163c4978af547a580a7d428754`. The report's fixture hashes matched the files in the preview source.

## Installed archive results

The qualification command installed the archive offline in a fresh npm project and exercised its installed stdio launcher against the fictional forum. The report marked all 262 required cases across 16 journeys as passed, with an overall verdict of `qualified`. Coverage includes independent harness approvals and startup, identity recovery, everyday forum work, rewards, both purchase paths, interruption and restart, and requester-private attachment delivery. The report records fictional reset state, request counts, caller outcomes and fixture hashes for each journey. These observations apply to the controlled fixtures.

## Reproduce

From a clean checkout of the tagged source with Node.js 26, npm, Git, OpenSSL and the GitHub CLI, run:

```sh
out="$(mktemp -d)"
gh release download v0.1.0 --repo Benson-mk/tsdm-mcp \
  --pattern tsdm-mcp-0.1.0.tgz --pattern release.json --dir "$out"
npm run qualify:v1 -- "$out/tsdm-mcp-0.1.0.tgz"
```

The replay writes `artifacts/v1-qualification.json`. Compare the replay's `candidate.archive.sha256` with the manifest and check that `verdict` is `qualified`. See the [qualification guide](../../../docs/v1-qualification.md) for the fixture setup and report fields.
