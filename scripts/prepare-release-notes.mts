import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const [manifestPath, mode, ...extra] = process.argv.slice(2);
if (!manifestPath || (mode && mode !== "--preview") || extra.length) {
  throw new Error(
    "Usage: node scripts/prepare-release-notes.mts <release.json> [--preview]",
  );
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (
  !isRecord(manifest) ||
  typeof manifest.tag !== "string" || !stableTag.test(manifest.tag) ||
  typeof manifest.sourceCommit !== "string" || !/^[0-9a-f]{40}$/.test(manifest.sourceCommit) ||
  typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)
) {
  throw new Error("Expected a stable release tag, full source commit, and SHA-256");
}

const { tag, sourceCommit, assetUrl, sha256 } = manifest;
const version = tag.slice(1);
const assetPath = `/releases/download/${tag}/tsdm-mcp-${version}.tgz`;
const download = typeof assetUrl === "string" ? URL.parse(assetUrl) : null;
if (
  typeof assetUrl !== "string" || !download || download.protocol !== "https:" || !download.pathname.endsWith(assetPath) ||
  download.search || download.hash || download.username || download.password
) {
  throw new Error("Expected the versioned MCP release asset URL");
}
const repository = assetUrl.slice(0, -assetPath.length);
const source = `${repository}/blob/${sourceCommit}`;
const summaryPath = `docs/releases/notes/${tag}.md`;
const summary = existsSync(summaryPath)
  ? readFileSync(summaryPath, "utf8").trim()
  : "";
if (!summary && mode !== "--preview") {
  throw new Error(`Write the version summary in ${summaryPath}`);
}
const qualificationPath = `evidence/release/${version}/README.md`;
const qualified = existsSync(qualificationPath) &&
  readFileSync(qualificationPath, "utf8").split(/\r?\n/).includes(`SHA-256: \`${sha256}\``);
if (!qualified && mode !== "--preview") {
  throw new Error(`Record release qualification for ${sha256} in ${qualificationPath}`);
}

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
const priorTags = git("tag", "--merged", sourceCommit, "--list", "v*")
  .split("\n")
  .filter((name) => name !== tag && stableTag.test(name));
const previousTag = priorTags.length
  ? git(
      "describe", "--tags", "--abbrev=0",
      ...priorTags.flatMap((name) => ["--match", name]),
      sourceCommit,
    )
  : null;
const range = previousTag ? `${previousTag}..${sourceCommit}` : sourceCommit;
const log = git("log", "--no-merges", "--reverse", "--format=%H%x09%s", range);
const config: unknown = JSON.parse(readFileSync(".github/release.yml", "utf8"));
if (!isRecord(config) || !isRecord(config.changelog) || !Array.isArray(config.changelog.categories)) {
  throw new Error("Expected release categories in .github/release.yml");
}

type ReleaseCategory = { title: string; labels: string[]; entries: string[] };
const categories = config.changelog.categories.map((category: unknown): ReleaseCategory => {
  if (!isRecord(category) || typeof category.title !== "string" || !Array.isArray(category.labels) ||
    !category.labels.every((label: unknown) => typeof label === "string")) {
    throw new Error("Expected a title and string labels for each release category");
  }
  return { title: category.title, labels: category.labels, entries: [] };
});
const fallback = categories.find((category) => category.labels.includes("*"));
if (!fallback) throw new Error("Release categories need a catch-all '*' category");

const labels = new Map([
  ["feat", "enhancement"],
  ["fix", "bug"],
  ["docs", "documentation"],
]);
for (const line of log ? log.split("\n") : []) {
  const separator = line.indexOf("\t");
  const sha = line.slice(0, separator);
  const subject = line.slice(separator + 1);
  const type = subject.match(/^([a-z]+)(?:\([^)]*\))?!?: /)?.[1];
  const label = type === undefined ? undefined : labels.get(type);
  const category = label === undefined ? undefined : categories.find(({ labels: keys }) => keys.includes(label));
  const escaped = subject.replace(/[\\`*_{}[\]<>]/g, "\\$&");
  (category ?? fallback).entries.push(
    `- ${escaped} ([${sha.slice(0, 7)}](${repository}/commit/${sha}))`,
  );
}

const sections = categories.flatMap(({ title, entries }) =>
  entries.length ? [`### ${title}`, "", ...entries, ""] : [],
);
const changes = previousTag
  ? `${repository}/compare/${previousTag}...${sourceCommit}`
  : `${repository}/commits/${sourceCommit}`;
console.log([
  summary || `> Release summary pending. Add \`${summaryPath}\`.`,
  "",
  "## What's Changed",
  "",
  ...(sections.length ? sections : ["No non-merge commits in this release.", ""]),
  `[Full changelog](${changes})`,
  "",
  "## Install",
  "",
  "Use Node.js 26.x on a POSIX system. In a dedicated npm project, install the archive and point your harness at the installed `node_modules/.bin/tsdm-mcp` launcher.",
  "",
  "```sh",
  `npm install --save-exact --engine-strict ${assetUrl}`,
  "```",
  "",
  `[Installation guide](${source}/README.en.md#install-and-configure) · [Release manifest](${repository}/releases/download/${tag}/release.json) · [Fixture report](${repository}/releases/download/${tag}/v1-qualification.json)`,
  "",
  qualified
    ? `[Release qualification](${source}/${qualificationPath})`
    : `> Release qualification pending. Add \`${qualificationPath}\`.`,
].join("\n"));
