import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_CORE = "(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)";
const PRERELEASE = "(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?";
const BUILD = "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";

export const SEMVER_RE = new RegExp(`^${SEMVER_CORE}${PRERELEASE}${BUILD}(?![\\s\\S])`);
export const TAG_RE = new RegExp(`^v${SEMVER_CORE}${PRERELEASE}${BUILD}(?![\\s\\S])`);

export const TRACKED_ARTIFACTS = [
  { name: "copilot-cli", repo: "github/copilot-cli", re: /github\/copilot-cli\/releases\/download\/([^/]+)\//g },
  { name: "gh", repo: "cli/cli", re: /cli\/cli\/releases\/download\/([^/]+)\//g },
  { name: "agent-browser", repo: "vercel-labs/agent-browser", re: /vercel-labs\/agent-browser\/releases\/download\/([^/]+)\//g },
];

export function parsePinnedArtifacts(content) {
  const pinned = [];
  const errors = [];
  for (const item of TRACKED_ARTIFACTS) {
    const rawTags = [...content.matchAll(item.re)].map((m) => m[1]);
    const invalid = rawTags.filter((tag) => !TAG_RE.test(tag));
    if (invalid.length > 0) {
      errors.push(`Invalid pinned tag for ${item.name} in build/artifacts`);
      continue;
    }
    const unique = [...new Set(rawTags)];
    if (unique.length !== 1) {
      errors.push(`Expected 1 pinned tag for ${item.name} in build/artifacts, found ${unique.length}`);
      continue;
    }
    pinned.push({ name: item.name, repo: item.repo, current: unique[0] });
  }
  return { pinned, errors };
}

export function parseNpmAuditResult(result) {
  if (result.error) throw new Error("npm audit could not execute");
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`npm audit exited with unexpected status ${result.status}`);
  }
  const raw = (result.stdout || "").trim();
  if (!raw) throw new Error(`npm audit produced empty output (status=${result.status})`);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("npm audit produced invalid JSON");
  }
  if (parsed.error) {
    throw new Error("npm audit reported an error");
  }
  const counts = parsed?.metadata?.vulnerabilities;
  if (!counts || typeof counts !== "object") {
    throw new Error("npm audit output missing metadata.vulnerabilities");
  }
  const sev = {};
  for (const level of ["critical", "high", "moderate"]) {
    const val = counts[level];
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
      throw new Error(`npm audit returned invalid ${level} vulnerability count`);
    }
    sev[level] = val;
  }
  if (sev.critical + sev.high + sev.moderate === 0) return null;
  return {
    area: "TUI security (`tui/package-lock.json`)",
    item: "npm audit",
    current: `${sev.critical} critical, ${sev.high} high, ${sev.moderate} moderate`,
    latest: "0 moderate+ vulnerabilities",
  };
}

export async function runAudit({
  pkgPath = "tui/package.json",
  artifactsPath = "build/artifacts",
  apiBase = process.env.GITHUB_API_URL || "https://api.github.com",
  npmRegistry = process.env.NPM_REGISTRY_URL || "https://registry.npmjs.org",
  ghToken = process.env.GH_TOKEN || "",
  fetchImpl = fetch,
  spawnImpl = spawnSync,
} = {}) {
  const findings = [];
  const errors = [];

  async function fetchJson(url, headers = {}) {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new Error("Invalid JSON response");
    }
  }

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const current = pkg.dependencies?.["@microsoft/copilot-sdk"] || "";
    if (!SEMVER_RE.test(current)) throw new Error("Invalid pinned @microsoft/copilot-sdk version");
    const data = await fetchJson(`${npmRegistry}/%40microsoft%2Fcopilot-sdk/latest`);
    const latest = typeof data?.version === "string" ? data.version : "";
    if (!SEMVER_RE.test(latest)) throw new Error("Invalid npm registry version for @microsoft/copilot-sdk");
    if (latest !== current) {
      findings.push({ area: "TUI SDK (`tui/package.json`)", item: "@microsoft/copilot-sdk", current, latest });
    }
  } catch {
    errors.push("Copilot SDK check failed");
  }

  try {
    const auditResult = spawnImpl(
      "npm",
      ["audit", "--prefix", "tui", "--omit=optional", "--audit-level=moderate", "--json", `--registry=${npmRegistry}`],
      { encoding: "utf8", timeout: 60_000 }
    );
    const finding = parseNpmAuditResult(auditResult);
    if (finding) findings.push(finding);
  } catch {
    errors.push("npm audit check failed");
  }

  try {
    const content = readFileSync(artifactsPath, "utf8");
    const { pinned, errors: parseErrors } = parsePinnedArtifacts(content);
    errors.push(...parseErrors);
    const ghHeaders = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agentos-weekly-maintenance",
      ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
    };
    for (const item of pinned) {
      try {
        const release = await fetchJson(`${apiBase}/repos/${item.repo}/releases/latest`, ghHeaders);
        const latest = typeof release?.tag_name === "string" ? release.tag_name : "";
        if (!TAG_RE.test(latest)) {
          errors.push(`Unexpected release tag format for ${item.repo}`);
          continue;
        }
        if (latest !== item.current) {
          findings.push({ area: "Pinned artifact (`build/artifacts`)", item: item.name, current: item.current, latest });
        }
      } catch {
        errors.push(`Release lookup failed for ${item.repo}`);
      }
    }
  } catch {
    errors.push("Pinned artifacts check failed");
  }

  return {
    checkedAt: new Date().toISOString(),
    hasArtifactUpdates: findings.some((f) => f.area.includes("build/artifacts")),
    findings,
    errors,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outPath = process.argv[2] || "/tmp/gh-aw/agent/audit-report.json";
  const report = await runAudit();
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Audit complete: ${report.findings.length} finding(s), ${report.errors.length} error(s) -> ${outPath}`);
}
