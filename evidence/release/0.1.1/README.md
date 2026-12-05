# TSDM MCP 0.1.1 qualification

The qualified archive is `tsdm-mcp-0.1.1.tgz`, 4,958,686 bytes.

SHA-256: `814076d09b88ceeed5b65f09c8cb1092ec05e4a673c381740a22f4d23018d64e`

The [release preview](https://github.com/Benson-mk/tsdm-mcp/actions/runs/47565683907) built commit `c8b9048f6a2dee96269ea56ff7ddebd44c50c8eb` with Node.js 26.13.1 and npm 11.20.0. The archive and report hashes matched the preview manifest. The installed TSDM SDK was 0.1.2 with bundle SHA-256 `fc570ead091a87681b85be766a2ba483500d8d163c4978af547a580a7d428754`. All recorded replay and fixture hashes matched the files in the preview commit.

The packed server installed offline in a fresh npm project. Its stdio launcher passed all 265 required cases across 16 journeys against the fictional forum, yielding the verdict `qualified`.

## Reproduce

From a clean checkout of `v0.1.1` with Node.js 26, npm, Git, OpenSSL and the GitHub CLI, run the following commands. The [qualification guide](../../../docs/v1-qualification.md) describes the report fields.

```sh
out="$(mktemp -d)"
gh release download v0.1.1 --repo Benson-mk/tsdm-mcp --pattern tsdm-mcp-0.1.1.tgz --dir "$out"
npm run qualify:v1 -- "$out/tsdm-mcp-0.1.1.tgz"
```

Check `artifacts/v1-qualification.json` for the `qualified` verdict and compare `candidate.archive.sha256` with the digest above.
