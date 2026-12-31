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

const ISSUE_MARKER = "<!-- agentos-weekly-maintenance -->";
const ISSUE_LABEL = "agent-ready";
const ISSUE_TITLE = "[maintenance] Update dependencies and pinned artifacts";

export function buildMaintenanceIssueBody(report) {
  const rows = report.findings.map((f) => `| ${f.area} | \`${f.item}\` | \`${f.current}\` | \`${f.latest}\` |`);
  const criteria = report.findings.map((f) => `- [ ] Update \`${f.item}\` from \`${f.current}\` to \`${f.latest}\``);
  const validation = [
    "- [ ] `bash scripts/validate.sh`",
    "- [ ] `bash build/pack-tui.sh dist/agentos-tui.tar.gz`",
  ];
  if (report.hasArtifactUpdates) {
    validation.push(
      "- [ ] Maintainer: before merge, run `bash build/build.sh core && bash tests/wsl.sh core --browser` and record the result on the PR",
      "- [ ] Maintainer: before merge, run `bash build/build.sh full && bash tests/wsl.sh --browser` and record the result on the PR"
    );
  }
  return [
    ISSUE_MARKER,
    "## Goal",
    "",
    "Keep AgentOS runtime dependencies, security posture, and SHA-256 pinned artifacts up to date.",
    "",
    "## Detected updates",
    "",
    "| Area | Package / Artifact | Current | Target |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "## Scope and non-goals",
    "",
    "- Keep each PR small and focused (target <= 300 lines); split TUI dependency updates from `build/artifacts` updates.",
    "- Audit npm candidate versions and install with `npm install --prefix tui --ignore-scripts --omit=optional`.",
    "- Recompute SHA-256 digests when updating URLs in `build/artifacts`.",
    "",
    "## Acceptance criteria",
    "",
    ...criteria,
    "",
    "## Validation",
    "",
    ...validation,
    "",
    "_Managed by `.github/workflows/weekly-maintenance.yml` (deterministic, zero-AIC, PAT-free). Assign this issue to Copilot to start an autonomous PR._",
  ].join("\n");
}

export async function syncMaintenanceIssue(report, {
  owner = process.env.OWNER || "",
  repo = process.env.REPO || "",
  ghToken = process.env.GH_TOKEN || "",
  apiBase = process.env.GITHUB_API_URL || "https://api.github.com",
  dryRun = process.env.DRY_RUN === "true",
  fetchImpl = fetch,
} = {}) {
  if (report.errors.length > 0) {
    throw new Error(`Maintenance audit failed: ${report.errors.join("; ")}`);
  }
  if (dryRun) {
    return { action: "dry-run", findings: report.findings.length };
  }
  if (!owner || !repo || !ghToken) {
    throw new Error("OWNER, REPO, and GH_TOKEN are required when syncing issues");
  }

  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "agentos-weekly-maintenance",
    "Content-Type": "application/json",
  };

  async function api(path, options = {}) {
    const res = await fetchImpl(`${apiBase}${path}`, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${options.method || "GET"} ${path} failed: HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  let existing = null;
  for (let page = 1; ; page++) {
    const batch = await api(`/repos/${owner}/${repo}/issues?state=open&labels=${encodeURIComponent(ISSUE_LABEL)}&per_page=100&page=${page}`);
    existing = batch.find((i) => !i.pull_request && (i.body || "").includes(ISSUE_MARKER)) || null;
    if (existing || batch.length < 100) break;
  }

  if (report.findings.length === 0) {
    if (existing) {
      await api(`/repos/${owner}/${repo}/issues/${existing.number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed" }),
      });
      return { action: "closed", number: existing.number };
    }
    return { action: "noop", number: null };
  }

  const body = buildMaintenanceIssueBody(report);
  if (existing) {
    await api(`/repos/${owner}/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ body }),
    });
    return { action: "updated", number: existing.number };
  }
  const created = await api(`/repos/${owner}/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify({ title: ISSUE_TITLE, body, labels: [ISSUE_LABEL] }),
  });
  return { action: "created", number: created.number };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const syncMode = process.argv.includes("--sync-issue");
  const report = await runAudit();
  if (syncMode) {
    const result = await syncMaintenanceIssue(report);
    console.log(`Weekly maintenance complete: action=${result.action}${result.number ? ` issue=#${result.number}` : ""} findings=${report.findings.length}`);
  } else {
    const outPath = process.argv[2] || "/tmp/audit-report.json";
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`Audit complete: ${report.findings.length} finding(s), ${report.errors.length} error(s) -> ${outPath}`);
  }
}
