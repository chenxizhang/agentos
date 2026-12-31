import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PREVIEW_TAG_RE = /^(v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-preview\.)(0|[1-9][0-9]*)$/;

export function changedFilesSince(tag, cwd = process.cwd()) {
  return execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", `${tag}..HEAD`], { cwd, encoding: "utf8" })
    .split("\0").filter(Boolean);
}

export function computeReleasePlan({ listTags, isAncestor, commitsSince, changedFilesSince }) {
  const tags = listTags();
  const latestTag = tags.find((t) => PREVIEW_TAG_RE.test(t));
  if (!latestTag) {
    return { ready: false, latestTag: null, nextTag: null, commitsAhead: 0, hasImageChanges: false, reason: "No existing vX.Y.Z-preview.N tag found" };
  }
  if (!isAncestor(latestTag)) {
    return { ready: false, latestTag, nextTag: null, commitsAhead: 0, hasImageChanges: false, reason: `Latest preview tag ${latestTag} is not an ancestor of main` };
  }
  const commitsAhead = commitsSince(latestTag);
  if (!Number.isInteger(commitsAhead) || commitsAhead <= 0) {
    return { ready: false, latestTag, nextTag: null, commitsAhead: 0, hasImageChanges: false, reason: `No new commits on main since ${latestTag}` };
  }
  const match = latestTag.match(PREVIEW_TAG_RE);
  const nextTag = `${match[1]}${Number(match[2]) + 1}`;
  if (tags.includes(nextTag)) {
    return { ready: false, latestTag, nextTag, commitsAhead, hasImageChanges: false, reason: `Target preview tag ${nextTag} already exists` };
  }
  const changed = changedFilesSince(latestTag);
  const hasImageChanges = changed.some((f) => f.startsWith("build/") || f.startsWith("rootfs/"));
  if (hasImageChanges) {
    return {
      ready: false,
      latestTag,
      nextTag,
      commitsAhead,
      hasImageChanges: true,
      reason: `Manual WSL verification required before releasing ${nextTag} (changes detected under build/ or rootfs/)`,
    };
  }
  return {
    ready: true,
    latestTag,
    nextTag,
    commitsAhead,
    hasImageChanges: false,
    reason: `Ready to dispatch Release workflow for ${nextTag} (${commitsAhead} new commit(s) since ${latestTag})`,
  };
}

export function runMainValidation({ spawnImpl = spawnSync, listTuiFiles = () => readdirSync("tui").filter((f) => f.endsWith(".js")).map((f) => `tui/${f}`) } = {}) {
  const steps = [
    { name: "npm-ci", cmd: "npm", args: ["ci", "--prefix", "tui", "--ignore-scripts", "--omit=optional", "--no-fund"] },
    ...listTuiFiles().map((file) => ({ name: "node-check", cmd: "node", args: ["--check", file] })),
    ...["rootfs/usr/local/bin/agentos", "build/build.sh", "build/pack-tui.sh", "tests/wsl.sh", "scripts/pr.sh"].map((script) => ({
      name: "bash-n",
      cmd: "bash",
      args: ["-n", script],
    })),
    { name: "unit-tests", cmd: "node", args: ["--test", ...readdirSync("tests").filter((f) => f.endsWith(".test.js")).sort().map((f) => `tests/${f}`)] },
  ];

  for (const step of steps) {
    const res = spawnImpl(step.cmd, step.args, { encoding: "utf8", timeout: 180_000 });
    if (res.error || res.status !== 0) {
      return { passed: false, failedStep: step.name };
    }
  }
  return { passed: true, failedStep: null };
}

export function buildReleaseReport({ dryRun = false, planOpts, validationOpts } = {}) {
  const plan = computeReleasePlan(planOpts || {
    listTags: () =>
      execFileSync("git", ["tag", "-l", "v*-preview.*", "--sort=-v:refname"], { encoding: "utf8" })
        .split("\n").map((s) => s.trim()).filter(Boolean),
    isAncestor: (tag) => {
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", tag, "HEAD"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
    commitsSince: (tag) =>
      Number(execFileSync("git", ["rev-list", `${tag}..HEAD`, "--count"], { encoding: "utf8" }).trim()),
    changedFilesSince,
  });

  if (!plan.ready) {
    return { ...plan, testsPassed: true, failedStep: null, dryRun: Boolean(dryRun) };
  }

  const validation = runMainValidation(validationOpts);
  return {
    ...plan,
    ready: plan.ready && validation.passed,
    testsPassed: validation.passed,
    failedStep: validation.failedStep,
    dryRun: Boolean(dryRun),
    reason: validation.passed ? plan.reason : `Main validation failed at step ${validation.failedStep}`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outPath = process.argv[2] || "/tmp/gh-aw/agent/release-readiness.json";
  const dryRun = process.env.DRY_RUN === "true";
  const report = buildReleaseReport({ dryRun });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Release readiness: ready=${report.ready}, nextTag=${report.nextTag}, ahead=${report.commitsAhead}, dryRun=${report.dryRun}`);
}
