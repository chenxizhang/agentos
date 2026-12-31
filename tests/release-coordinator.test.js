import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildReleaseReport, changedFilesSince, computeReleasePlan, runMainValidation } from "../scripts/release-check.mjs";

const rcMd = readFileSync(new URL("../.github/workflows/release-coordinator.md", import.meta.url), "utf8");
const rcLock = readFileSync(new URL("../.github/workflows/release-coordinator.lock.yml", import.meta.url), "utf8");

test("image change detection includes moved-out paths and preserves unusual filenames", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agentos-release-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "--quiet");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "diff.renames", "true");
    for (const directory of ["build", "rootfs", "docs"]) mkdirSync(join(cwd, directory));
    writeFileSync(join(cwd, "build", "moved"), "image input\n");
    writeFileSync(join(cwd, "rootfs", "moved"), "rootfs input\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "Initial image inputs");
    git("tag", "v1.0.0-preview.14");
    renameSync(join(cwd, "build", "moved"), join(cwd, "docs", "build-moved"));
    renameSync(join(cwd, "rootfs", "moved"), join(cwd, "docs", "rootfs-moved"));
    const unusual = ["build/tab\tname", "rootfs/new\nline", 'build/"quoted"', "rootfs/é ", "docs/trailing "];
    for (const file of unusual) writeFileSync(join(cwd, file), "new input\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "Move and add inputs");
    const changed = changedFilesSince("v1.0.0-preview.14", cwd);
    for (const file of ["build/moved", "rootfs/moved", ...unusual]) {
      assert.ok(changed.includes(file), `Missing unchanged path spelling: ${JSON.stringify(file)}`);
    }
    const plan = computeReleasePlan({
      listTags: () => ["v1.0.0-preview.14"],
      isAncestor: () => true,
      commitsSince: () => 1,
      changedFilesSince: () => changed,
    });
    assert.equal(plan.hasImageChanges, true);
    assert.equal(plan.ready, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("computeReleasePlan computes next preview tag, verifies ancestry, and rejects empty or colliding releases", () => {
  const ready = computeReleasePlan({
    listTags: () => ["v1.0.0-preview.14", "v1.0.0-preview.13"],
    isAncestor: () => true,
    commitsSince: () => 4,
    changedFilesSince: () => ["tui/main.js", "readme.md"],
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.nextTag, "v1.0.0-preview.15");
  assert.equal(ready.hasImageChanges, false);

  const imageChanges = computeReleasePlan({
    listTags: () => ["v1.0.0-preview.14"],
    isAncestor: () => true,
    commitsSince: () => 2,
    changedFilesSince: () => ["tui/main.js", "build/artifacts"],
  });
  assert.equal(imageChanges.ready, false);
  assert.equal(imageChanges.hasImageChanges, true);
  assert.match(imageChanges.reason, /WSL verification required/);

  const noNew = computeReleasePlan({
    listTags: () => ["v1.0.0-preview.14"],
    isAncestor: () => true,
    commitsSince: () => 0,
    changedFilesSince: () => [],
  });
  assert.equal(noNew.ready, false);
  assert.match(noNew.reason, /No new commits/);

  const notAncestor = computeReleasePlan({
    listTags: () => ["v1.0.0-preview.14"],
    isAncestor: () => false,
    commitsSince: () => 2,
    changedFilesSince: () => [],
  });
  assert.equal(notAncestor.ready, false);
  assert.match(notAncestor.reason, /not an ancestor/);

  const collision = computeReleasePlan({
    listTags: () => ["v1.0.0-preview.14", "v1.0.0-preview.15"],
    isAncestor: () => true,
    commitsSince: () => 2,
    changedFilesSince: () => [],
  });
  assert.equal(collision.ready, false);
  assert.match(collision.reason, /already exists/);
});

test("buildReleaseReport runs main validation only when commits are ahead and fails closed on test failure", () => {
  let validated = false;
  const skipReport = buildReleaseReport({
    dryRun: false,
    planOpts: { listTags: () => ["v1.0.0-preview.14"], isAncestor: () => true, commitsSince: () => 0, changedFilesSince: () => [] },
    validationOpts: { spawnImpl: () => { validated = true; return { status: 0 }; } },
  });
  assert.equal(validated, false);
  assert.equal(skipReport.ready, false);
  assert.equal(skipReport.testsPassed, null);
  assert.equal(skipReport.failedStep, null);

  const failReport = buildReleaseReport({
    dryRun: false,
    planOpts: { listTags: () => ["v1.0.0-preview.14"], isAncestor: () => true, commitsSince: () => 2, changedFilesSince: () => ["tui/main.js"] },
    validationOpts: {
      listTuiFiles: () => ["tui/main.js"],
      spawnImpl: (cmd, args) => ({ status: args[0] === "--test" ? 1 : 0 }),
    },
  });
  assert.equal(failReport.ready, false);
  assert.equal(failReport.testsPassed, false);
  assert.equal(failReport.failedStep, "unit-tests");

  const okValidation = runMainValidation({
    listTuiFiles: () => ["tui/main.js"],
    spawnImpl: () => ({ status: 0 }),
  });
  assert.deepEqual(okValidation, { passed: true, failedStep: null });
});

test("gh-aw release-coordinator workflow is PAT-free, offline, and dispatches release.yml on default branch only", () => {
  assert.match(rcMd, /copilot-requests: write/);
  assert.match(rcMd, /schedule: weekly on friday/);
  assert.match(rcMd, /network: \{\}/);
  assert.match(rcMd, /workflows: \[release\]/);
  assert.match(rcMd, /report-as-issue: false/);
  assert.doesNotMatch(rcMd, /COPILOT_ASSIGN_TOKEN|COPILOT_GITHUB_TOKEN/);

  assert.match(rcLock, /^name: "Release Coordinator"$/m);
  assert.match(rcLock, /copilot-requests: write/);
  assert.match(rcLock, /COPILOT_GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(rcLock, /\\"workflows\\":\[\\"release\\"\]/);
  assert.match(rcLock, /\\"report-as-issue\\":\\"false\\"/);
});
