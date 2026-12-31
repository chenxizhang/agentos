import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";

const issueWorkerMd = readFileSync(new URL("../.github/workflows/issue-worker.md", import.meta.url), "utf8");
const issueWorkerLock = readFileSync(new URL("../.github/workflows/issue-worker.lock.yml", import.meta.url), "utf8");

test("gh-aw issue-worker workflow is PAT-free, offline during agent execution, and scopes comments and concurrency per issue", () => {
  assert.match(issueWorkerMd, /copilot-requests: write/);
  assert.match(issueWorkerMd, /network: \{\}/);
  assert.match(issueWorkerMd, /ref: main/);
  assert.match(issueWorkerMd, /labels: \[agent-pr\]/);
  assert.match(issueWorkerMd, /reviewers: \[copilot\]/);
  assert.match(issueWorkerMd, /draft: false/);
  assert.match(issueWorkerMd, /auto-merge: squash/);
  assert.match(issueWorkerMd, /protected-files: fallback-to-issue/);
  assert.match(issueWorkerMd, /bash build\/pack-tui\.sh dist\/agentos-tui\.tar\.gz/);
  assert.doesNotMatch(issueWorkerMd, /target: "\*"/);
  assert.doesNotMatch(issueWorkerMd, /COPILOT_ASSIGN_TOKEN|COPILOT_GITHUB_TOKEN/);

  assert.match(issueWorkerLock, /^name: "Issue Worker"$/m);
  assert.match(issueWorkerLock, /gh-aw-issue-worker-\$\{\{/);
  assert.match(issueWorkerLock, /copilot-requests: write/);
  assert.match(issueWorkerLock, /COPILOT_GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(issueWorkerLock, /\\"base_branch\\":\\"main\\"/);
  assert.match(issueWorkerLock, /\\"draft\\":false/);
  assert.match(issueWorkerLock, /\\"auto_merge\\":\\"squash\\"/);
  assert.match(issueWorkerLock, /\\"labels\\":\[\\"agent-pr\\"\]/);
  assert.match(issueWorkerLock, /\\"reviewers\\":\[\\"copilot\\"\]/);
  assert.match(issueWorkerLock, /\\"report-as-issue\\":\\"false\\"/);
  assert.match(issueWorkerLock, /shell\(bash scripts\/validate\.sh\)/);
  assert.match(issueWorkerLock, /shell\(bash build\/pack-tui\.sh dist\/agentos-tui\.tar\.gz\)/);
  assert.doesNotMatch(issueWorkerLock, /shell\(node --test:\*\)|shell\(node --check:\*\)|shell\(bash -n:\*\)/);

  const validatePath = new URL("../scripts/validate.sh", import.meta.url);
  execFileSync("bash", ["-n", validatePath.pathname]);
  assert.ok((statSync(validatePath).mode & 0o111) !== 0, "scripts/validate.sh must be executable");
});

test("offline issue worker defers build and rootfs issues that require image and WSL validation", () => {
  assert.match(issueWorkerMd, /Do not modify `build\/` or `rootfs\/` from this offline worker\./);
  assert.match(issueWorkerMd, /If implementing an issue requires changes under either path, leave an issue comment explaining that the image builds and real WSL checks required by `agents\.md` cannot run in this offline sandbox, call `noop`, and stop without editing files or opening a PR\./);
});
