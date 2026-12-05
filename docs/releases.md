# MCP CI and releases

MCP CI runs for pull requests and pushes to `main`. It installs from the npm lockfile on Node.js 26, checks strict TypeScript and generated server files, packs a tarball, installs that tarball offline in an empty npm project and exercises the installed stdio launcher with the [fictional-forum qualification suite](v1-qualification.md). Successful runs retain `tsdm-mcp-<version>.tgz`, `release.json` and `v1-qualification.json` for 30 days. The manifest records the source commit, archive and report digests, and Node and npm versions.

## Preview and qualify

1. For a new version, run `npm version <version> --no-git-tag-version` to update `package.json` and `package-lock.json`. The launcher reports the version from the package.
2. Fill in `docs/releases/notes/v<version>.md` using the [release summary template](releases/notes/template.md). The workflow adds a categorized changelog from conventional commits since the nearest previous stable tag, installation instructions and links to qualification evidence.
3. Run **Build and publish MCP release** manually for the candidate branch. The preview uploads the candidate and renders `RELEASE_NOTES.md`. Missing release notes or a qualification record for the exact archive SHA-256 appear as pending. Manual dispatch builds a preview even when given a tag.
4. Review the report using the [evidence worksheet](v1-evidence-report.md). Commit `evidence/release/<version>/README.md` and include the exact line `` SHA-256: `<digest>` `` with the actual 64-character lowercase hex digest. Record the reviewed preview run, Node and npm versions, installed SDK version and the observed qualification result. The final tagged run must qualify independently and produce the same archive digest. If it differs, review and record the rebuilt candidate before tagging an unpublished version.

From a clean checkout, reproduce the package checks with Node.js 26, npm, Git and OpenSSL:

```sh
npm ci --engine-strict --ignore-scripts --no-audit --no-fund
npm run check
npm run check:generated
candidate="$(mktemp -d)"
version="$(node -p 'require("./package.json").version')"
npm pack --ignore-scripts --pack-destination "$candidate"
npm run qualify:v1 -- "$candidate/tsdm-mcp-$version.tgz"
```

Run the release-note rehearsal and render a local preview using the manifest from the workflow’s candidate artifact:

```sh
node tests/release-notes.mts
node scripts/prepare-release-notes.mts /absolute/path/to/release.json --preview > RELEASE_NOTES.md
```

Run both commands from the repository root with Node.js 26. The preview uses local Git history, the version summary and any recorded qualification for the manifest’s archive digest. Use a checkout with the candidate commit and its preceding stable tags available locally.

After changing server TypeScript, run `npm run build` and commit the generated `.mjs` files beside their `.mts` sources under `src/`. `npm run check:generated` compares each generated runtime file byte for byte with fresh compiler output under `artifacts/build/`. The tarball contains the runnable `.mjs` files and bundled runtime dependencies. See the [strict reply migration notes](ticket-35-reply.md) for the development checks.

The report is written to `artifacts/v1-qualification.json`. Keep release notes and evidence outside the package payload so recording qualification leaves the candidate archive unchanged.

## Publish from a version tag

In **Settings → Environments → `github-release`**, select deployment tags matching `v*` and leave required reviewers off. Enable **immutable releases** in the repository’s general settings before publishing.

After merging the candidate, notes and digest record into `main`, push its matching `vMAJOR.MINOR.PATCH` tag. The workflow qualifies the archive, verifies its digest and the source commit, then verifies the remote tag and the prepared files before publishing the archive, manifest and fixture report to GitHub Releases. Distribution is through the immutable GitHub Release. Each harness owner installs and configures the npm tarball locally.

If GitHub leaves an unpublished draft after a failed upload, inspect the draft before retrying. Ship any corrections to published assets in a new version.
