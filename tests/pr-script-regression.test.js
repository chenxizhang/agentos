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

test("TUI manifest changes install lockfile dependencies before testing", () => {
  for (const changedPath of ["tui/package.json", "tui/package-lock.json"]) {
    const output = runBash(`
npm() { printf 'npm:%s\\n' "$*"; }
bash() { :; }
node() { printf 'node:%s\\n' "$*"; }
validate_changed_paths ${JSON.stringify(changedPath)}
`);
    const install = output.indexOf("npm:ci --prefix tui --ignore-scripts --omit=optional --no-fund");
    const tests = output.indexOf("node:--test");
    assert.ok(install >= 0 && tests > install, output);
  }
  const unrelated = runBash(`
npm() { printf 'unexpected npm\\n'; }
bash() { :; }
node() { :; }
validate_changed_paths "tui/package.json.backup
tui/agent.js"
`);
  assert.doesNotMatch(unrelated, /unexpected npm/);
});

test("dependency installation failure stops validation before tests", () => {
  const result = spawnSync("bash", ["-c", `
source ${JSON.stringify(scriptFile)}
npm() { return 1; }
node() { printf 'unexpected node\\n'; }
validate_changed_paths "tui/package-lock.json"
`], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /unexpected node/);
});

test("push requires review confirmation and classifies both sides of renames", () => {
  const setup = `
source ${JSON.stringify(scriptFile)}
git() {
  case "$*" in
    "rev-parse --show-toplevel") printf '%s\\n' ${JSON.stringify(repoDir)} ;;
    "branch --show-current") echo feature ;;
    "status --porcelain") : ;;
    "config --local --get user.email") echo person@example.com ;;
    "remote get-url origin"|"remote get-url --push origin") echo https://github.com/chenxizhang/agentos.git ;;
    "fetch --quiet origin main") : ;;
    "rev-list --count origin/main..HEAD") echo 1 ;;
    "diff --numstat origin/main...HEAD"|"diff --name-only origin/main...HEAD") : ;;
    "diff --no-renames --name-only origin/main...HEAD") printf 'build/old\\ndocs/new\\n' ;;
    "rev-parse HEAD") echo abc123 ;;
    "push -u origin feature") echo pushed; return 42 ;;
    *) echo "unexpected git: $*" >&2; return 1 ;;
  esac
}
gh-as() { :; }
validate_changed_paths() { printf 'classified:%s\\n' "$1"; }
`;
  const missing = spawnSync("bash", ["-c", `${setup}\nmain`], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /adversarial review.*--confirm-review/);
  assert.doesNotMatch(missing.stdout, /pushed/);

  const confirmed = spawnSync("bash", ["-c", `${setup}\nmain --confirm-review`], { encoding: "utf8" });
  assert.equal(confirmed.status, 42, confirmed.stderr);
  assert.match(confirmed.stdout, /classified:build\/old\ndocs\/new/);
  assert.match(confirmed.stdout, /pushed/);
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
