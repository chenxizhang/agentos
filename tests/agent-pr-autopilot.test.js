import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workflow = readFileSync(new URL("../.github/workflows/agent-pr-autopilot.yml", import.meta.url), "utf8");
const script = workflow.split("node - <<'EOF'\n")[1].split("\n          EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const definitions = script.slice(0, script.lastIndexOf("main().catch"));
const headSha = "a".repeat(40);
const initialSha = "0".repeat(40);

function makePull(overrides = {}) {
  return {
    number: 16,
    node_id: "PR_node_16",
    state: "open",
    draft: true,
    title: "Include the Copilot SDK in runtime updates",
    changed_files: 6,
    auto_merge: null,
    user: { login: "chenxizhang" },
    base: {
      ref: "main",
      sha: "b".repeat(40),
      repo: { full_name: "chenxizhang/agentos", default_branch: "main" },
    },
    head: {
      ref: "copilot/update-copilot-sdk-checks",
      sha: headSha,
      repo: { full_name: "chenxizhang/agentos" },
    },
    ...overrides,
  };
}

function makeAgentRun(overrides = {}) {
  return {
    id: 500,
    event: "dynamic",
    path: "dynamic/copilot-swe-agent/copilot",
    actor: { id: 198982749, login: "Copilot" },
    head_branch: "copilot/update-copilot-sdk-checks",
    head_sha: initialSha,
    head_repository: { full_name: "chenxizhang/agentos" },
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-29T10:12:46Z",
    updated_at: "2026-12-29T10:17:45Z",
    pull_requests: [{ number: 16, head: { sha: headSha } }],
    ...overrides,
  };
}

function makeCommit(overrides = {}) {
  return {
    sha: headSha,
    committer: { login: "web-flow" },
    commit: {
      message: "Bundle pinned SDK\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>",
      committer: { date: "2026-12-29T10:16:21Z" },
      verification: { verified: true, reason: "valid" },
    },
    ...overrides,
  };
}

function makeCheck(id, name, status = "completed", conclusion = "success", overrides = {}) {
  return {
    id,
    name,
    status,
    conclusion,
    details_url: `https://github.com/chenxizhang/agentos/actions/runs/${id}/job/${id + 1000}`,
    check_suite: { id },
    ...overrides,
  };
}

function harness({
  pulls = [makePull()],
  pullSequence = null,
  agentRuns = [makeAgentRun()],
  agentRunSequence = null,
  commits = { [headSha]: makeCommit() },
  ciChecks = [makeCheck(10, "test")],
  reviewerChecks = [makeCheck(20, "copilot-pull-request-reviewer")],
  reviewerCheckSequence = null,
  reviews = [{ user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: headSha }],
  reviewSequence = null,
  workflowRuns = {},
  workflowJobs = {},
  notFoundRuns = [],
  notFoundJobs = [],
  convertedToDraft = false,
  convertToDraftActors = null,
  ciDefinitionChanged = false,
  ciDefinitionMissing = false,
  targetSha = "",
  allowSleep = false,
  sleepAdvances = [],
  autoMergeError = null,
} = {}) {
  const readyCalls = [];
  const draftRollbackCalls = [];
  const autoMergeCalls = [];
  const reviewRequests = [];
  let sleeps = 0;
  let pullFetches = 0;
  let agentFetches = 0;
  let reviewerFetches = 0;
  let reviewFetches = 0;
  let now = 0;

  const context = vm.createContext({
    URL,
    Date: class extends Date {
      static now() { return now; }
    },
    console: { log() {}, error() {} },
    process: {
      env: { OWNER: "chenxizhang", REPO: "agentos", TARGET_SHA: targetSha },
      exit(code) { throw new Error(`exit ${code}`); },
    },
    setTimeout(fn, ms) {
      if (!allowSleep) throw new Error("Unexpected sleep");
      now += sleepAdvances[sleeps] ?? ms;
      sleeps++;
      fn();
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      const path = parsed.pathname;
      let body;

      if (path.endsWith("/graphql")) {
        const { query, variables } = JSON.parse(options.body);
        if (query.includes("CONVERT_TO_DRAFT_EVENT")) {
          let nodes;
          if (convertToDraftActors) {
            nodes = convertToDraftActors.map((login) => ({ __typename: "ConvertToDraftEvent", actor: { login } }));
          } else {
            nodes = (typeof convertedToDraft === "function" ? convertedToDraft(sleeps) : convertedToDraft)
              ? [{ __typename: "ConvertToDraftEvent", actor: { login: "chenxizhang" } }] : [];
          }
          body = {
            data: {
              repository: {
                pullRequest: {
                  timelineItems: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes,
                  },
                },
              },
            },
          };
        } else if (query.includes("markPullRequestReadyForReview")) {
          readyCalls.push(variables);
          body = { data: { markPullRequestReadyForReview: { pullRequest: { id: variables.pullRequestId, isDraft: false } } } };
        } else if (query.includes("convertPullRequestToDraft")) {
          draftRollbackCalls.push(variables);
          body = { data: { convertPullRequestToDraft: { pullRequest: { id: variables.pullRequestId, isDraft: true } } } };
        } else if (query.includes("enablePullRequestAutoMerge")) {
          autoMergeCalls.push(variables);
          if (autoMergeError) {
            body = { errors: [{ message: autoMergeError }] };
          } else {
            body = {
              data: {
                enablePullRequestAutoMerge: {
                  pullRequest: { id: variables.pullRequestId, autoMergeRequest: { enabledAt: "2026-12-29T10:20:00Z", mergeMethod: "SQUASH" } },
                },
              },
            };
          }
        } else {
          throw new Error(`Unexpected GraphQL query: ${query}`);
        }
      } else if (path.endsWith("/pulls")) {
        body = pulls;
      } else if (path.endsWith("/contents/.github/workflows/ci.yml")) {
        if (ciDefinitionMissing) {
          return { ok: false, status: 404, async text() { return "Not Found"; } };
        }
        body = { type: "file", sha: ciDefinitionChanged && parsed.searchParams.get("ref") === headSha ? "changed" : "base" };
      } else if (/\/pulls\/\d+$/.test(path)) {
        const number = Number(path.split("/").at(-1));
        if (pullSequence) {
          body = pullSequence[Math.min(pullFetches++, pullSequence.length - 1)];
        } else {
          body = pulls.find((pull) => pull.number === number);
        }
      } else if (/\/pulls\/\d+\/requested_reviewers$/.test(path) && options.method === "POST") {
        reviewRequests.push(JSON.parse(options.body));
        body = {};
      } else if (/\/pulls\/\d+\/reviews$/.test(path)) {
        body = reviewSequence
          ? reviewSequence[Math.min(reviewFetches, reviewSequence.length - 1)]
          : reviews;
        reviewFetches++;
      } else if (path.endsWith("/actions/runs")) {
        const runs = agentRunSequence
          ? agentRunSequence[Math.min(agentFetches++, agentRunSequence.length - 1)]
          : agentRuns;
        body = { workflow_runs: runs };
      } else if (/\/actions\/jobs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFoundJobs.includes(id)) {
          return { ok: false, status: 404, async text() { return "Not Found"; } };
        }
        body = workflowJobs[id] || {
          run_id: id - 1000,
          head_sha: headSha,
          check_run_url: `https://api.github.com/repos/chenxizhang/agentos/check-runs/${id - 1000}`,
        };
      } else if (/\/actions\/runs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFoundRuns.includes(id)) {
          return { ok: false, status: 404, async text() { return "Not Found"; } };
        }
        if (workflowRuns[id]) {
          body = workflowRuns[id];
        } else if (ciChecks.some((c) => c.id === id)) {
          body = {
            event: "pull_request",
            path: ".github/workflows/ci.yml",
            head_sha: headSha,
            check_suite_id: id,
          };
        } else {
          body = {
            event: "dynamic",
            path: "dynamic/agents/copilot-pull-request-reviewer",
            actor: { id: 175728472, login: "Copilot" },
            head_sha: headSha,
            check_suite_id: id,
          };
        }
      } else if (path.includes("/commits/") && path.endsWith("/check-runs")) {
        const name = parsed.searchParams.get("check_name");
        if (name === "test") {
          body = { check_runs: ciChecks };
        } else {
          const current = reviewerCheckSequence
            ? reviewerCheckSequence[Math.min(reviewerFetches++, reviewerCheckSequence.length - 1)]
            : reviewerChecks;
          body = { check_runs: current };
        }
      } else if (/\/commits\/[0-9a-f]+$/.test(path)) {
        const sha = path.split("/").at(-1);
        body = commits[sha] || makeCommit({ sha });
      } else {
        throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
      }

      return { ok: true, status: 200, async json() { return body; } };
    },
  });

  vm.runInContext(definitions, context);
  return {
    run: () => vm.runInContext("main()", context),
    readyCalls,
    draftRollbackCalls,
    autoMergeCalls,
    reviewRequests,
    sleeps: () => sleeps,
    reviewFetches: () => reviewFetches,
  };
}

test("promotes a verified completed Copilot cloud agent draft PR and enables squash auto-merge", async () => {
  const h = harness();
  await h.run();
  assert.deepEqual(h.readyCalls, [{ pullRequestId: "PR_node_16" }]);
  assert.deepEqual(h.autoMergeCalls, [{ pullRequestId: "PR_node_16", expectedHeadOid: headSha }]);
  assert.deepEqual(h.reviewRequests, []);
});

test("requests Copilot code review when no trusted reviewer activity exists on head", async () => {
  const h = harness({ reviewerChecks: [] });
  await h.run();
  assert.equal(h.readyCalls.length, 1);
  assert.equal(h.autoMergeCalls.length, 1);
  assert.deepEqual(h.reviewRequests, [{ reviewers: ["copilot-pull-request-reviewer[bot]"] }]);
});

test("ignores manual human draft PRs without a trusted Copilot cloud agent run", async () => {
  const h = harness({ agentRuns: [] });
  await h.run();
  assert.deepEqual(h.readyCalls, []);
  assert.deepEqual(h.autoMergeCalls, []);
});

test("requires trusted agent provenance covering the expected SHA and rejects later or unverified commits", async () => {
  // Real Copilot runs start on the initial plan commit and produce web-flow verified commits within the run window.
  const validInitialPlanRun = harness();
  await validInitialPlanRun.run();
  assert.equal(validInitialPlanRun.readyCalls.length, 1);

  // Also accepts a direct head_sha match without extra commit lookup.
  const directMatch = harness({ agentRuns: [makeAgentRun({ head_sha: headSha, pull_requests: [{ number: 16 }] })] });
  await directMatch.run();
  assert.equal(directMatch.readyCalls.length, 1);

  // Rejects commits pushed after the agent run completed, human web-flow edits without Copilot co-author, unverified commits, or unlinked PR heads.
  for (const options of [
    { agentRuns: [makeAgentRun({ pull_requests: [{ number: 16, head: { sha: "b".repeat(40) } }] })] },
    { agentRuns: [makeAgentRun({ pull_requests: [{ number: 16 }] })] },
    { commits: { [headSha]: makeCommit({ commit: { ...makeCommit().commit, committer: { date: "2026-12-29T10:18:00Z" } } }) } },
    { commits: { [headSha]: makeCommit({ commit: { ...makeCommit().commit, message: "Manual web UI edit" } }) } },
    { commits: { [headSha]: makeCommit({ committer: { login: "chenxizhang" } }) } },
    { commits: { [headSha]: makeCommit({ commit: { ...makeCommit().commit, verification: { verified: false } } }) } },
  ]) {
    const h = harness(options);
    await h.run();
    assert.deepEqual(h.readyCalls, []);
    assert.deepEqual(h.autoMergeCalls, []);
  }

  // Still waits when any trusted agent run on the PR is in progress.
  const stillRunning = harness({
    agentRuns: [
      makeAgentRun({ id: 501, head_sha: "b".repeat(40), status: "in_progress", conclusion: null }),
      makeAgentRun(),
    ],
  });
  await stillRunning.run();
  assert.deepEqual(stillRunning.readyCalls, []);
});

test("validates the job/check association without equating their identifiers", async () => {
  const h = harness();
  await h.run();
  assert.equal(h.readyCalls.length, 1);

  for (const overrides of [
    { run_id: 99 },
    { head_sha: "b".repeat(40) },
    { check_run_url: "https://api.github.com/repos/chenxizhang/agentos/check-runs/99" },
    { check_run_url: "https://api.github.com/repos/other/agentos/check-runs/10" },
    { check_run_url: "https://example.com/repos/chenxizhang/agentos/check-runs/10" },
  ]) {
    const rejected = harness({
      workflowJobs: {
        1010: {
          run_id: 10,
          head_sha: headSha,
          check_run_url: "https://api.github.com/repos/chenxizhang/agentos/check-runs/10",
          ...overrides,
        },
      },
    });
    await rejected.run();
    assert.deepEqual(rejected.readyCalls, []);
  }

  const missing = harness({ notFoundJobs: [1010] });
  await missing.run();
  assert.deepEqual(missing.readyCalls, []);
});

test("rejects spoofed agent runs, failed agent runs, fork PRs, bot authors, WIP titles, empty PRs, and converted drafts", async () => {
  const cases = [
    { agentRuns: [makeAgentRun({ path: ".github/workflows/spoof.yml" })] },
    { agentRuns: [makeAgentRun({ actor: { id: 123, login: "Copilot" } })] },
    { agentRuns: [makeAgentRun({ head_repository: { full_name: "attacker/agentos" } })] },
    { agentRuns: [makeAgentRun({ pull_requests: [{ number: 99 }] })] },
    { agentRuns: [makeAgentRun({ conclusion: "failure" })] },
    { pulls: [makePull({ head: { ref: "copilot/x", sha: headSha, repo: { full_name: "attacker/agentos" } } })] },
    { pulls: [makePull({ user: { login: "openai-code-agent[bot]" } })] },
    { pulls: [makePull({ base: { ref: "release", repo: { full_name: "chenxizhang/agentos", default_branch: "main" } } })] },
    { pulls: [makePull({ title: "[WIP] Draft work in progress" })] },
    { pulls: [makePull({ changed_files: 0 })] },
    { convertedToDraft: true },
  ];

  for (const options of cases) {
    const h = harness(options);
    await h.run();
    assert.deepEqual(h.readyCalls, []);
    assert.deepEqual(h.autoMergeCalls, []);
  }
});

test("requires a trusted passing CI test check and skips missing 404 workflow runs", async () => {
  const spoofed = harness({
    ciChecks: [makeCheck(11, "test")],
    workflowRuns: {
      11: { event: "pull_request", path: ".github/workflows/fake.yml", head_sha: headSha, check_suite_id: 11 },
    },
  });
  await spoofed.run();
  assert.deepEqual(spoofed.readyCalls, []);

  const failedCi = harness({ ciChecks: [makeCheck(11, "test", "completed", "failure")] });
  await failedCi.run();
  assert.deepEqual(failedCi.readyCalls, []);

  const with404 = harness({
    ciChecks: [makeCheck(12, "test"), makeCheck(10, "test")],
    notFoundRuns: [12],
  });
  await with404.run();
  assert.equal(with404.readyCalls.length, 1);
});

test("does not promote when the PR changes or removes the CI definition", async () => {
  for (const options of [{ ciDefinitionChanged: true }, { ciDefinitionMissing: true }]) {
    const h = harness(options);
    await h.run();
    assert.deepEqual(h.readyCalls, []);
    assert.deepEqual(h.autoMergeCalls, []);
  }
});

test("polls in-progress agent runs during workflow_run and exits cleanly on sweep or newer commit", async () => {
  const sweep = harness({
    agentRuns: [makeAgentRun({ status: "in_progress", conclusion: null })],
    targetSha: "",
  });
  await sweep.run();
  assert.deepEqual(sweep.readyCalls, []);
  assert.equal(sweep.sleeps(), 0);

  const waitsThenPromotes = harness({
    targetSha: headSha,
    allowSleep: true,
    agentRunSequence: [
      [makeAgentRun({ status: "in_progress", conclusion: null })],
      [makeAgentRun({ status: "completed", conclusion: "success" })],
    ],
  });
  await waitsThenPromotes.run();
  assert.equal(waitsThenPromotes.sleeps(), 1);
  assert.equal(waitsThenPromotes.readyCalls.length, 1);

  const convertedDuringWait = harness({
    targetSha: headSha,
    allowSleep: true,
    agentRunSequence: [
      [makeAgentRun({ status: "in_progress", conclusion: null })],
      [makeAgentRun({ status: "completed", conclusion: "success" })],
    ],
    convertedToDraft: (sleeps) => sleeps > 0,
  });
  await convertedDuringWait.run();
  assert.equal(convertedDuringWait.sleeps(), 1);
  assert.deepEqual(convertedDuringWait.readyCalls, []);

  const superseded = harness({
    targetSha: headSha,
    allowSleep: true,
    agentRunSequence: [
      [makeAgentRun({ status: "in_progress", conclusion: null })],
      [makeAgentRun({ status: "completed", conclusion: "success" })],
    ],
    pullSequence: [
      makePull(),
      makePull({ head: { ref: "copilot/update-copilot-sdk-checks", sha: "b".repeat(40), repo: { full_name: "chenxizhang/agentos" } } }),
    ],
  });
  await superseded.run();
  assert.equal(superseded.sleeps(), 1);
  assert.deepEqual(superseded.readyCalls, []);
});

test("handles idempotent auto-merge already enabled response", async () => {
  const h = harness({ autoMergeError: "Pull request auto merge is already enabled" });
  await h.run();
  assert.equal(h.readyCalls.length, 1);
  assert.equal(h.autoMergeCalls.length, 1);
});

test("rolls back to draft when auto-merge setup fails and allows retrying rollback-only drafts", async () => {
  const h = harness({ autoMergeError: "Pull request is in clean status" });
  await assert.rejects(h.run(), /exit 1/);
  assert.equal(h.readyCalls.length, 1);
  assert.equal(h.autoMergeCalls.length, 1);
  assert.deepEqual(h.draftRollbackCalls, [{ pullRequestId: "PR_node_16" }]);

  // An automated github-actions rollback does not block future promotion retries.
  const retry = harness({ convertToDraftActors: ["github-actions"] });
  await retry.run();
  assert.equal(retry.readyCalls.length, 1);

  // A human convert-to-draft still permanently blocks promotion.
  const humanOptOut = harness({ convertToDraftActors: ["github-actions", "chenxizhang"] });
  await humanOptOut.run();
  assert.deepEqual(humanOptOut.readyCalls, []);
});

test("waits for an in-progress Copilot review on the promoted head before handing off to the gate", async () => {
  const promoted = harness({
    targetSha: headSha,
    allowSleep: true,
    pullSequence: [
      makePull(),
      makePull(),
      makePull({ draft: false }),
    ],
    reviewerCheckSequence: [
      [makeCheck(20, "copilot-pull-request-reviewer", "in_progress", null)],
      [makeCheck(20, "copilot-pull-request-reviewer", "in_progress", null)],
      [makeCheck(20, "copilot-pull-request-reviewer", "completed", "success")],
    ],
  });
  await promoted.run();
  assert.equal(promoted.readyCalls.length, 1);
  assert.equal(promoted.sleeps(), 1);

  // Scheduled sweeps never poll for pending reviews.
  const sweep = harness({
    targetSha: "",
    allowSleep: true,
    reviewerChecks: [makeCheck(20, "copilot-pull-request-reviewer", "in_progress", null)],
  });
  await sweep.run();
  assert.equal(sweep.readyCalls.length, 1);
  assert.equal(sweep.sleeps(), 0);
});

test("waits until an exact-head Copilot review record appears after a successful check", async () => {
  const promoted = harness({
    targetSha: headSha,
    allowSleep: true,
    pullSequence: [makePull(), makePull(), makePull({ draft: false })],
    reviewSequence: [
      [],
      [{ user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: initialSha }],
      [{ user: { login: "chenxizhang" }, commit_id: headSha }],
      [{ user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: headSha }],
    ],
  });
  await promoted.run();
  assert.equal(promoted.sleeps(), 3);
  assert.equal(promoted.reviewFetches(), 4);
});

test("ignores a stale failed or cancelled check while awaiting the requested replacement", async () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const stale = makeCheck(20, "copilot-pull-request-reviewer", "completed", conclusion);
    const promoted = harness({
      targetSha: headSha,
      allowSleep: true,
      pullSequence: [makePull(), makePull(), makePull({ draft: false })],
      reviewerCheckSequence: [
        [stale],
        [stale],
        [],
        [makeCheck(21, "copilot-pull-request-reviewer", "in_progress", null), stale],
        [makeCheck(21, "copilot-pull-request-reviewer"), stale],
      ],
    });
    await promoted.run();
    assert.equal(promoted.sleeps(), 3);
    assert.equal(promoted.reviewFetches(), 1);
    assert.deepEqual(promoted.reviewRequests, [{ reviewers: ["copilot-pull-request-reviewer[bot]"] }]);
  }
});

test("hands off when the replacement reviewer check fails", async () => {
  const stale = makeCheck(20, "copilot-pull-request-reviewer", "completed", "failure");
  const promoted = harness({
    targetSha: headSha,
    allowSleep: true,
    pullSequence: [makePull(), makePull(), makePull({ draft: false })],
    reviewerCheckSequence: [
      [stale],
      [stale],
      [makeCheck(21, "copilot-pull-request-reviewer", "completed", "failure"), stale],
    ],
  });
  await promoted.run();
  assert.equal(promoted.sleeps(), 1);
});

test("reserves a review window after the cloud-agent wait consumes its deadline", async () => {
  const promoted = harness({
    targetSha: headSha,
    allowSleep: true,
    sleepAdvances: [10 * 60 * 1000],
    pullSequence: [makePull(), makePull(), makePull(), makePull({ draft: false })],
    agentRunSequence: [
      [makeAgentRun({ status: "in_progress", conclusion: null })],
      [makeAgentRun()],
    ],
    reviewerCheckSequence: [
      [makeCheck(20, "copilot-pull-request-reviewer", "in_progress", null)],
      [makeCheck(20, "copilot-pull-request-reviewer", "in_progress", null)],
      [makeCheck(20, "copilot-pull-request-reviewer")],
    ],
  });
  await promoted.run();
  assert.equal(promoted.readyCalls.length, 1);
  assert.equal(promoted.sleeps(), 2);
});

test("bounds the review wait when no requested reviewer check appears", async () => {
  const promoted = harness({
    targetSha: headSha,
    allowSleep: true,
    pullSequence: [makePull(), makePull(), makePull({ draft: false })],
    reviewerChecks: [],
  });
  await promoted.run();
  assert.equal(promoted.readyCalls.length, 1);
  assert.equal(promoted.sleeps(), 40);
});

test("workflow stays trusted, avoids checkout, and enforces squash auto-merge with expectedHeadOid", () => {
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /schedule:\n\s+- cron: "\*\/15 \* \* \* \*"/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /pull-requests: write/);
  assert.match(workflow, /expectedHeadOid/);
  assert.match(workflow, /concurrency:\n\s+group: agent-pr-autopilot-reconciliation\n\s+cancel-in-progress: false\n\s+queue: max/);
  assert.match(workflow, /timeout-minutes: 22/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout/);
});
