import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workflow = readFileSync(new URL("../.github/workflows/copilot-review-gate.yml", import.meta.url), "utf8");
const script = workflow.split("node - <<'EOF'\n")[1].split("\n          EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const definitions = script.slice(0, script.lastIndexOf("main().catch"));
const headSha = "a".repeat(40);

function reviewerCheck(id, status = "completed", conclusion = "success") {
  return {
    id, name: "copilot-pull-request-reviewer", status, conclusion,
    details_url: `https://github.com/chenxizhang/agentos/actions/runs/${id}/job/${id}`,
    check_suite: { id },
  };
}

function harness({ pulls, checks = [reviewerCheck(1)], checkSequence = null, missingReviews = [], unresolved = [],
  untrusted = [], notFound = [], targetSha = "", pollPending = "", provenance = {}, allowSleep = false, apiError = false } = {}) {
  const updates = [];
  let creates = 0;
  let sleeps = 0;
  let checkFetches = 0;
  const context = vm.createContext({
    URL, Map, Date,
    console: { log() {}, error() {} },
    process: { env: { OWNER: "chenxizhang", REPO: "agentos", TARGET_SHA: targetSha, POLL_PENDING: pollPending },
      exit(code) { throw new Error(`exit ${code}`); } },
    setTimeout(fn) {
      if (!allowSleep) throw new Error("A sweep must not poll");
      sleeps++;
      fn();
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (apiError && path.includes("/commits/")) {
        return { ok: false, status: 500, async text() { return "Internal Server Error"; } };
      }
      let body;
      if (path.endsWith("/graphql")) {
        const number = JSON.parse(options.body).variables.number;
        body = { data: { repository: { pullRequest: { reviewThreads: {
          nodes: [{ isResolved: !unresolved.includes(number) }],
          pageInfo: { hasNextPage: false },
        } } } } };
      } else if (path.endsWith("/pulls")) {
        body = pulls || [{ number: 9, head: { sha: headSha }, draft: false }];
      } else if (/\/pulls\/\d+$/.test(path)) {
        body = (pulls || []).find((pull) => pull.number === Number(path.split("/").at(-1)));
      } else if (path.endsWith("/reviews")) {
        const number = Number(path.split("/").at(-2));
        body = missingReviews.includes(number) ? [] : [{
          user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: headSha,
        }];
      } else if (/\/actions\/runs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFound.includes(id)) {
          return { ok: false, status: 404, async text() { return "Not Found"; } };
        }
        body = {
          event: untrusted.includes(id) ? "pull_request" : "dynamic",
          path: "dynamic/agents/copilot-pull-request-reviewer",
          actor: { id: 175728472, login: "Copilot" },
          head_sha: headSha, check_suite_id: id, ...provenance,
        };
      } else if (path.includes("/commits/")) {
        const isReviewer = parsed.searchParams.get("check_name") === "copilot-pull-request-reviewer";
        const currentChecks = isReviewer && checkSequence
          ? checkSequence[Math.min(checkFetches++, checkSequence.length - 1)]
          : checks;
        body = { check_runs: isReviewer ? currentChecks : [] };
      } else if (options.method === "POST" && path.endsWith("/check-runs")) {
        creates++;
        body = { id: 100 };
      } else if (options.method === "PATCH") {
        updates.push(JSON.parse(options.body));
        body = {};
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return { ok: true, status: 200, async json() { return body; } };
    },
  });
  vm.runInContext(definitions, context);
  return {
    run: () => vm.runInContext("main()", context),
    trusted: () => vm.runInContext(`getTrustedReviewerChecks("${headSha}")`, context),
    updates, creates: () => creates, sleeps: () => sleeps,
  };
}

test("shared heads aggregate every PR before publishing success", async () => {
  const pulls = [9, 10].map((number) => ({ number, head: { sha: headSha }, draft: false }));
  for (const targetSha of ["", headSha]) {
    const gate = harness({ pulls, unresolved: [10], targetSha });
    await gate.run();
    assert.equal(gate.creates(), 1);
    assert.equal(gate.updates.at(-1).conclusion, "failure");
    assert.match(gate.updates.at(-1).output.summary, /PR #10: 1 unresolved/);
  }
  const passing = harness({ pulls });
  await passing.run();
  assert.equal(passing.creates(), 1);
  assert.equal(passing.updates.at(-1).conclusion, "success");
  assert.match(passing.updates.at(-1).output.summary, /PR #9: 0 unresolved/);
  assert.match(passing.updates.at(-1).output.summary, /PR #10: 0 unresolved/);
});

test("sweeps leave delayed review records pending without polling", async () => {
  const gate = harness({ missingReviews: [9] });
  await gate.run();
  assert.equal(gate.creates(), 1);
  assert.deepEqual(gate.updates, []);
});

test("untargeted autopilot handoff leaves pending reviews without polling", async () => {
  const gate = harness({ pollPending: "1", checks: [reviewerCheck(1, "in_progress", null)] });
  await gate.run();
  assert.equal(gate.sleeps(), 0);
  assert.deepEqual(gate.updates, []);
});

test("targeted CI handoff polls pending reviews", async () => {
  const pulls = [{ number: 9, head: { sha: headSha }, draft: false }];
  const gate = harness({
    pulls,
    targetSha: headSha,
    allowSleep: true,
    checkSequence: [
      [reviewerCheck(1, "in_progress", null)],
      [reviewerCheck(1, "completed", "success")],
    ],
  });
  await gate.run();
  assert.equal(gate.sleeps(), 1);
  assert.equal(gate.updates.at(-1).conclusion, "success");
});

test("a lookalike success cannot override a trusted pending or failed check", async () => {
  for (const status of ["in_progress", "completed"]) {
    const gate = harness({
      checks: [reviewerCheck(2), reviewerCheck(1, status, "failure")],
      untrusted: [2],
    });
    await gate.run();
    if (status === "completed") {
      assert.equal(gate.updates.at(-1).conclusion, "failure");
    } else {
      assert.deepEqual(gate.updates, []);
    }
  }
});

test("reviewer provenance must match the dynamic workflow, actor, SHA, and suite", async () => {
  for (const provenance of [
    { path: ".github/workflows/spoof.yml" },
    { actor: { id: 123, login: "Copilot" } },
    { head_sha: "b".repeat(40) },
    { check_suite_id: 2 },
  ]) {
    const gate = harness({ provenance });
    assert.equal((await gate.trusted()).length, 0);
  }
});

test("foreign and malformed reviewer check URLs are not trusted", async () => {
  for (const details_url of [
    "https://github.com/other/agentos/actions/runs/1/job/1",
    "https://example.com/chenxizhang/agentos/actions/runs/1/job/1",
    "https://github.com/chenxizhang/agentos/actions/runs/1/job/2",
    "not a URL",
  ]) {
    const gate = harness({ checks: [{ ...reviewerCheck(1), details_url }] });
    assert.equal((await gate.trusted()).length, 0);
  }
});

test("missing workflow runs (404) are skipped so genuine trusted checks still pass", async () => {
  const gate = harness({
    checks: [reviewerCheck(2), reviewerCheck(1)],
    notFound: [2],
  });
  const trusted = await gate.trusted();
  assert.equal(trusted.length, 1);
  assert.equal(trusted[0].id, 1);
});

test("workflow keeps the verifier trusted and grants read-only Actions access", () => {
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /workflows: \["CI", "Agent PR Autopilot"\]/);
  assert.match(workflow, /schedule:\n\s+- cron: "\*\/15 \* \* \* \*"/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /pull-requests: read/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout/);
});

test("unexpected API failures still exit non-zero while blocked gates report via check-runs", async () => {
  const broken = harness({ apiError: true });
  await assert.rejects(broken.run(), /exit 1/);
});

test("CI workflow accepts ready_for_review events", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /ready_for_review/);
});
