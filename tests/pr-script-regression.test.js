import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = new URL("../scripts/pr.sh", import.meta.url);
const script = readFileSync(scriptPath, "utf8");
const repoDir = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const scriptFile = fileURLToPath(scriptPath);

function runBash(code) {
  return execFileSync("bash", ["-c", `source ${JSON.stringify(scriptFile)}\n${code}`], {
    encoding: "utf8",
  });
}

test("scripts/pr.sh passes bash syntax validation and remains executable", () => {
  execFileSync("bash", ["-n", scriptFile]);
  assert.ok((statSync(scriptPath).mode & 0o111) !== 0);
});

test("caller-relative body files resolve and missing files fail closed", () => {
  const output = runBash(`
resolve_body_file ${JSON.stringify(`${repoDir}/tests`)} "pr-script-regression.test.js"
`);
  assert.equal(output.trim(), `${repoDir}/tests/pr-script-regression.test.js`);

  const stdin = runBash('resolve_body_file "/other/directory" "-"');
  assert.equal(stdin.trim(), "-");

  const missing = spawnSync("bash", ["-c", `
source ${JSON.stringify(scriptFile)}
resolve_body_file ${JSON.stringify(`${repoDir}/tests`)} "missing-body.md"
`], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Body file does not exist or is not readable/);
});

test("packaging and script changes trigger pack-tui while unrelated changes do not", () => {
  const packaging = runBash(`
bash() { printf 'bash:%s\n' "$*"; }
node() { printf 'node:%s\n' "$*"; }
validate_changed_paths "scripts/pr.sh
build/pack-tui.sh"
`);
  assert.match(packaging, /bash:build\/pack-tui\.sh dist\/agentos-tui\.tar\.gz/);
  assert.match(packaging, /node:--test/);

  for (const changedPath of ["rootfs/usr/local/bin/agentos", "tests/wsl.sh"]) {
    const output = runBash(`
bash() { printf 'bash:%s\n' "$*"; }
node() { printf 'node:%s\n' "$*"; }
CONFIRM_WSL=1
validate_changed_paths ${JSON.stringify(changedPath)}
`);
    assert.match(output, /bash:build\/pack-tui\.sh dist\/agentos-tui\.tar\.gz/);
  }

  const unrelated = runBash(`
bash() { printf 'bash:%s\n' "$*"; }
node() { printf 'node:%s\n' "$*"; }
validate_changed_paths "readme.md"
`);
  assert.doesNotMatch(unrelated, /pack-tui\.sh dist/);
  assert.match(unrelated, /node:--test/);
});

test("build and rootfs changes require both core and full image validation", () => {
  const output = runBash(`
bash() { printf 'bash:%s\n' "$*"; }
node() { printf 'node:%s\n' "$*"; }
CONFIRM_WSL=0
validate_changed_paths "build/build.sh
rootfs/usr/local/bin/agentos"
`);
  assert.match(output, /bash:build\/build\.sh core/);
  assert.match(output, /bash:tests\/wsl\.sh core --browser/);
  assert.match(output, /bash:build\/build\.sh full/);
  assert.match(output, /bash:tests\/wsl\.sh --browser/);
  assert.match(output, /bash:build\/pack-tui\.sh dist\/agentos-tui\.tar\.gz/);
  assert.match(output, /node:--test/);
});

test("explicit WSL confirmation avoids local core/full WSL validation", () => {
  const output = runBash(`
bash() { printf 'bash:%s\n' "$*"; }
node() { printf 'node:%s\n' "$*"; }
CONFIRM_WSL=1
validate_changed_paths "build/dockerfile
rootfs/etc/skel/.copilot/settings.json"
`);
  assert.doesNotMatch(output, /build\/build\.sh (core|full)/);
  assert.doesNotMatch(output, /bash:tests\/wsl\.sh (core --browser|--browser)/);
  assert.match(output, /Confirmed: core and full image builds and core\/full WSL checks were completed elsewhere/);
});

test("reused drafts are promoted only when isDraft is true", () => {
  const output = runBash(`
gh-as() { printf 'gh-as:%s\n' "$*"; }
promote_reused_draft 42 true
promote_reused_draft 43 false
`);
  assert.match(output, /gh-as:chenxizhang pr ready 42 --repo github\.com\/chenxizhang\/agentos/);
  assert.doesNotMatch(output, /ready 43/);
});

test("merge wait is bounded and succeeds when the PR head reaches pushed SHA", () => {
  const output = runBash(`
gh-as() { printf 'abc123\n'; }
sleep() { :; }
PR_HEAD_POLL_ATTEMPTS=4
PR_HEAD_POLL_INTERVAL_SECONDS=0
wait_for_pr_head 42 abc123
`);
  assert.equal(output.trim(), "");
});

test("merge wait returns failure after bounded mismatch", () => {
  const result = spawnSync("bash", ["-c", `
source ${JSON.stringify(scriptFile)}
gh-as() { printf 'old-sha\\n'; }
sleep() { :; }
PR_HEAD_POLL_ATTEMPTS=3
PR_HEAD_POLL_INTERVAL_SECONDS=0
wait_for_pr_head 42 new-sha
`], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Timed out waiting for PR #42 head to propagate to new-sha/);
});
