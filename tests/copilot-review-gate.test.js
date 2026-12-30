import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workflow = readFileSync(new URL("../.github/workflows/copilot-review-gate.yml", import.meta.url), "utf8");
const autopilotScript = workflow.split("node - <<'AUTOPILOT_EOF'\n")[1].split("\n          AUTOPILOT_EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const autopilotDefs = autopilotScript.slice(0, autopilotScript.lastIndexOf("main().catch"));

const gateScript = workflow.split("node - <<'GATE_EOF'\n")[1].split("\n          GATE_EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const gateDefs = gateScript.slice(0, gateScript.lastIndexOf("main().catch"));

const headSha = "a".repeat(40);
const secondHeadSha = "c".repeat(40);
const initialSha = "0".repeat(40);

function makeDraftPull(overrides = {}) {
  return {
    number: 16,
    node_id: "PR_node_16",
    state: "open",
    draft: true,
    title: "Include the Copilot SDK in runtime updates",
    changed_files: 6,
    auto_merge: null,
    user: { login: "chenxizhang" },
    base: { ref: "main", sha: "b".repeat(40), repo: { full_name: "chenxizhang/agentos", default_branch: "main" } },
    head: { ref: "copilot/update-copilot-sdk", sha: headSha, repo: { full_name: "chenxizhang/agentos" } },
    ...overrides,
  };
}

function makeAgentRun(overrides = {}) {
  return {
    id: 500,
    event: "dynamic",
    path: "dynamic/copilot-swe-agent/copilot",
    actor: { id: 198982749, login: "Copilot" },
    head_branch: "copilot/update-copilot-sdk",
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
      verification: { verified: true },
    },
    ...overrides,
  };
}

function makeCheck(id, name = "copilot-pull-request-reviewer", status = "completed", conclusion = "success", overrides = {}) {
  return {
    id,
    name,
    status,
    conclusion,
    started_at: "2026-12-30T08:00:00Z",
    details_url: `https://github.com/chenxizhang/agentos/actions/runs/${id}/job/${id + 1000}`,
    check_suite: { id },
    ...overrides,
  };
}

function autopilotHarness({
  pulls = [makeDraftPull()],
  agentRuns = [makeAgentRun()],
  agentRunSequence = null,
  commits = { [headSha]: makeCommit() },
  ciChecks = [makeCheck(10, "test")],
  reviewerChecks = [makeCheck(20, "copilot-pull-request-reviewer")],
  workflowRuns = {},
  workflowJobs = {},
  notFoundRuns = [],
  convertedToDraftActors = [],
  ciDefinitionChanged = false,
  targetSha = "",
  allowSleep = false,
  autoMergeError = null,
} = {}) {
  const readyCalls = [];
  const rollbackCalls = [];
  const autoMergeCalls = [];
  const reviewRequests = [];
  const outputMap = {};
  let sleeps = 0;
  let agentFetches = 0;
  let now = 1_700_000_000_000;

  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const context = vm.createContext({
    URL, Set, Date: FakeDate,
    require() {
      return {
        appendFileSync(_p, data) {
          for (const line of String(data).split("\n")) {
            const idx = line.indexOf("=");
            if (idx > 0) outputMap[line.slice(0, idx)] = line.slice(idx + 1);
          }
        },
      };
    },
    console: { log() {}, error() {} },
    process: {
      env: { OWNER: "chenxizhang", REPO: "agentos", TARGET_SHA: targetSha, GITHUB_OUTPUT: "/tmp/out" },
      exit(code) { throw new Error(`exit ${code}`); },
    },
    setTimeout(fn, ms = 0) {
      if (!allowSleep) throw new Error("Unexpected sleep");
      sleeps++;
      now += ms;
      fn();
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      const path = parsed.pathname;
      let body;
      if (path.endsWith("/graphql")) {
        const { query, variables } = JSON.parse(options.body);
        if (query.includes("CONVERT_TO_DRAFT_EVENT")) {
          body = {
            data: {
              repository: {
                pullRequest: {
                  timelineItems: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: convertedToDraftActors.map((login) => ({ actor: { login } })),
                  },
                },
              },
            },
          };
        } else if (query.includes("markPullRequestReadyForReview")) {
          readyCalls.push(variables);
          body = { data: { markPullRequestReadyForReview: { pullRequest: { id: variables.id } } } };
        } else if (query.includes("convertPullRequestToDraft")) {
          rollbackCalls.push(variables);
          body = { data: { convertPullRequestToDraft: { pullRequest: { id: variables.id } } } };
        } else if (query.includes("enablePullRequestAutoMerge")) {
          autoMergeCalls.push(variables);
          if (autoMergeError) {
            body = { errors: [{ message: autoMergeError }] };
          } else {
            body = { data: { enablePullRequestAutoMerge: { pullRequest: { id: variables.pullRequestId } } } };
          }
        } else {
          throw new Error(`Unexpected GraphQL: ${query}`);
        }
      } else if (path.endsWith("/pulls")) {
        body = pulls;
      } else if (/\/pulls\/\d+$/.test(path)) {
        body = pulls.find((p) => p.number === Number(path.split("/").at(-1)));
      } else if (path.endsWith("/contents/.github/workflows/ci.yml")) {
        body = { type: "file", sha: ciDefinitionChanged && parsed.searchParams.get("ref") === headSha ? "changed" : "base" };
      } else if (path.endsWith("/requested_reviewers") && options.method === "POST") {
        reviewRequests.push(JSON.parse(options.body));
        body = {};
      } else if (path.endsWith("/actions/runs")) {
        body = { workflow_runs: agentRunSequence ? agentRunSequence[Math.min(agentFetches++, agentRunSequence.length - 1)] : agentRuns };
      } else if (/\/actions\/jobs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        body = workflowJobs[id] || {
          run_id: id - 1000,
          head_sha: headSha,
          check_run_url: `https://api.github.com/repos/chenxizhang/agentos/check-runs/${id - 1000}`,
        };
      } else if (/\/actions\/runs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFoundRuns.includes(id)) return { ok: false, status: 404, async text() { return "Not Found"; } };
        if (workflowRuns[id]) {
          body = workflowRuns[id];
        } else if (ciChecks.some((c) => c.id === id)) {
          body = {
            event: "pull_request",
            path: ".github/workflows/ci.yml",
            head_branch: "copilot/update-copilot-sdk",
            head_sha: headSha,
            check_suite_id: id,
            pull_requests: [{ number: 16, base: { ref: "main" } }],
          };
        } else {
          body = {
            event: "dynamic", path: "dynamic/agents/copilot-pull-request-reviewer",
            actor: { id: 175728472, login: "Copilot" }, head_sha: headSha, check_suite_id: id,
          };
        }
      } else if (path.includes("/commits/") && path.endsWith("/check-runs")) {
        body = { check_runs: parsed.searchParams.get("check_name") === "test" ? ciChecks : reviewerChecks };
      } else if (/\/commits\/[0-9a-f]+$/.test(path)) {
        body = commits[path.split("/").at(-1)];
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return { ok: true, status: 200, async json() { return body; } };
    },
  });
  vm.runInContext(autopilotDefs, context);
  return {
    run: () => vm.runInContext("main()", context),
    readyCalls, rollbackCalls, autoMergeCalls, reviewRequests, outputMap,
    sleeps: () => sleeps,
  };
}

function gateHarness({
  pulls = [{ number: 9, head: { sha: headSha }, draft: false, labels: [] }],
  pullsSequence = null,
  checks = [makeCheck(1)],
  checkSequence = null,
  gateChecks = [],
  reviewsByPr = null,
  unresolved = [],
  existingComments = [],
  untrusted = [],
  notFound = [],
  provenance = {},
  targetSha = headSha,
  pollPending = "",
  pollTimeoutMs = "",
  requestedAfterMap = "{}",
  allowSleep = false,
  rateLimitRemaining = null,
  reviewerError = false,
} = {}) {
  const updates = [];
  const labelsAdded = [];
  const commentsPosted = [];
  const sleepDelays = [];
  const requestOrder = [];
  let creates = 0;
  let sleeps = 0;
  let checkFetches = 0;
  let pullFetches = 0;
  let restRequests = 0;
  let fakeNow = 1_700_000_000_000;

  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  }

  const headersObj = rateLimitRemaining === null ? undefined : {
    get: (name) => name.toLowerCase() === "x-ratelimit-remaining" ? String(rateLimitRemaining) : null,
  };

  const context = vm.createContext({
    URL, Map, Set, Date: FakeDate,
    console: { log() {}, error() {} },
    process: {
      env: {
        OWNER: "chenxizhang", REPO: "agentos",
        TARGET_SHA: targetSha, POLL_PENDING: pollPending,
        POLL_TIMEOUT_MS: pollTimeoutMs, REQUESTED_AFTER_MAP: requestedAfterMap,
      },
      exit(code) { throw new Error(`exit ${code}`); },
    },
    setTimeout(fn, ms = 0) {
      if (!allowSleep) throw new Error("A sweep must not poll");
      sleeps++;
      sleepDelays.push(ms);
      fakeNow += ms;
      fn();
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      const path = parsed.pathname;
      const isGraphql = path.endsWith("/graphql");
      requestOrder.push(`${options.method || "GET"} ${path}${parsed.search}`);
      if (!isGraphql) restRequests++;
      if (reviewerError && path.includes("/commits/") && parsed.searchParams.get("check_name") === "copilot-pull-request-reviewer") {
        return { ok: false, status: 500, headers: headersObj, async text() { return "Internal Server Error"; } };
      }
      let body;
      if (isGraphql) {
        const number = JSON.parse(options.body).variables.number;
        body = {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: unresolved.includes(number) ? [{ isResolved: false }] : [{ isResolved: true }],
                },
              },
            },
          },
        };
      } else if (path.endsWith("/pulls")) {
        body = pullsSequence ? pullsSequence[Math.min(pullFetches++, pullsSequence.length - 1)] : pulls;
      } else if (path.endsWith("/reviews")) {
        const num = Number(path.split("/").at(-2));
        body = reviewsByPr ? (reviewsByPr[num] || []) : [{
          user: { login: "copilot-pull-request-reviewer[bot]" },
          state: "COMMENTED",
          commit_id: headSha,
          submitted_at: "2026-12-30T08:05:00Z",
          body: "<!-- ccr-overview-v2 -->\nLooks good.",
        }];
      } else if (/\/issues\/\d+\/labels$/.test(path) && options.method === "POST") {
        labelsAdded.push({ pr: Number(path.split("/").at(-2)), ...JSON.parse(options.body) });
        body = [];
      } else if (/\/issues\/\d+\/comments$/.test(path)) {
        if (options.method === "POST") {
          commentsPosted.push({ pr: Number(path.split("/").at(-2)), ...JSON.parse(options.body) });
          body = { id: 1 };
        } else {
          body = existingComments;
        }
      } else if (/\/actions\/jobs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFound.includes(id - 1000)) return { ok: false, status: 404, headers: headersObj, async text() { return "Not Found"; } };
        body = {
          run_id: id - 1000,
          head_sha: headSha,
          check_run_url: `https://api.github.com/repos/chenxizhang/agentos/check-runs/${id - 1000}`,
        };
      } else if (/\/actions\/runs\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        if (notFound.includes(id)) return { ok: false, status: 404, headers: headersObj, async text() { return "Not Found"; } };
        body = {
          event: untrusted.includes(id) ? "pull_request" : "dynamic",
          path: "dynamic/agents/copilot-pull-request-reviewer",
          actor: { id: 175728472, login: "Copilot" },
          head_sha: headSha,
          check_suite_id: id,
          ...provenance,
        };
      } else if (path.includes("/commits/") && path.endsWith("/check-runs")) {
        const isReviewer = parsed.searchParams.get("check_name") === "copilot-pull-request-reviewer";
        const current = isReviewer && checkSequence
          ? checkSequence[Math.min(checkFetches++, checkSequence.length - 1)]
          : checks;
        body = { check_runs: isReviewer ? current : gateChecks };
      } else if (options.method === "POST" && path.endsWith("/check-runs")) {
        creates++;
        body = { id: 100 };
      } else if (options.method === "PATCH") {
        updates.push(JSON.parse(options.body));
        body = {};
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return { ok: true, status: 200, headers: headersObj, async json() { return body; } };
    },
  });
  vm.runInContext(gateDefs, context);
  return {
    run: () => vm.runInContext("main()", context),
    trusted: () => vm.runInContext(`getTrustedReviewerChecks("${headSha}")`, context),
    updates, labelsAdded, commentsPosted, sleepDelays, requestOrder,
    creates: () => creates, sleeps: () => sleeps, restRequests: () => restRequests,
  };
}

test("autopilot promotes verified Copilot drafts, outputs active heads, and preserves per-SHA replacement IDs across sweeps", async () => {
  const targeted = autopilotHarness({ targetSha: headSha, reviewerChecks: [] });
  await targeted.run();
  assert.equal(targeted.readyCalls.length, 1);
  assert.equal(targeted.autoMergeCalls.length, 1);
  assert.equal(targeted.autoMergeCalls[0].expectedHeadOid, headSha);
  assert.equal(targeted.reviewRequests.length, 1);
  assert.deepEqual(JSON.parse(targeted.outputMap.heads), [headSha]);
  assert.deepEqual(JSON.parse(targeted.outputMap.requested_after_map), {});

  const sweepWithRetry = autopilotHarness({
    pulls: [
      makeDraftPull(),
      { number: 20, state: "open", draft: false, head: { sha: secondHeadSha } },
    ],
    reviewerChecks: [makeCheck(20, "copilot-pull-request-reviewer", "completed", "failure")],
  });
  await sweepWithRetry.run();
  assert.deepEqual(JSON.parse(sweepWithRetry.outputMap.heads), [headSha, secondHeadSha]);
  assert.deepEqual(JSON.parse(sweepWithRetry.outputMap.requested_after_map), { [headSha]: 20 });

  const idleSweep = autopilotHarness({ pulls: [] });
  await idleSweep.run();
  assert.deepEqual(JSON.parse(idleSweep.outputMap.heads), []);
});

test("autopilot rejects spoofed, unverified, wrong-branch CI, CI-modified, WIP, fork, bot-authored, or manually converted drafts", async () => {
  for (const cfg of [
    { agentRuns: [] },
    { agentRuns: [makeAgentRun({ conclusion: "failure" })] },
    { agentRuns: [makeAgentRun({ actor: { id: 1, login: "other" } })] },
    { commits: { [headSha]: makeCommit({ commit: { message: "no trailer", committer: { date: "2026-12-29T10:16:21Z" }, verification: { verified: true } } }) } },
    { workflowRuns: { 10: { event: "pull_request", path: ".github/workflows/ci.yml", head_branch: "other-branch", head_sha: headSha, check_suite_id: 10 } } },
    { ciDefinitionChanged: true },
    { convertedToDraftActors: ["chenxizhang"] },
    { pulls: [makeDraftPull({ title: "[WIP] Draft work" })] },
    { pulls: [makeDraftPull({ changed_files: 0 })] },
    { pulls: [makeDraftPull({ user: { login: "openai-code-agent[bot]" } })] },
    { pulls: [makeDraftPull({ head: { ref: "feat", sha: headSha, repo: { full_name: "fork/agentos" } } })] },
  ]) {
    const run = autopilotHarness(cfg);
    await run.run();
    assert.equal(run.readyCalls.length, 0);
    assert.equal(run.autoMergeCalls.length, 0);
  }
});

test("autopilot rolls back draft on auto-merge error and allows retrying rollback-only drafts", async () => {
  const failed = autopilotHarness({ autoMergeError: "Protected branch ruleset error" });
  await assert.rejects(failed.run(), /exit 1/);
  assert.equal(failed.readyCalls.length, 1);
  assert.equal(failed.rollbackCalls.length, 1);

  const retryable = autopilotHarness({ convertedToDraftActors: ["github-actions[bot]"] });
  await retryable.run();
  assert.equal(retryable.readyCalls.length, 1);
  assert.equal(retryable.autoMergeCalls.length, 1);
});

test("autopilot polls in-progress agent runs on targeted CI and does not poll on sweeps", async () => {
  const targeted = autopilotHarness({
    targetSha: headSha,
    allowSleep: true,
    agentRunSequence: [
      [makeAgentRun({ status: "in_progress", conclusion: null })],
      [makeAgentRun({ status: "completed", conclusion: "success" })],
    ],
  });
  await targeted.run();
  assert.equal(targeted.sleeps(), 1);
  assert.equal(targeted.readyCalls.length, 1);

  const sweep = autopilotHarness({
    agentRuns: [makeAgentRun({ status: "in_progress", conclusion: null })],
  });
  await sweep.run();
  assert.equal(sweep.sleeps(), 0);
  assert.equal(sweep.readyCalls.length, 0);
});

test("reconcile passes gate once substantive Copilot review lands and defers unresolved threads to native ruleset", async () => {
  const gate = gateHarness({ pollPending: "1", unresolved: [9] });
  await gate.run();
  assert.equal(gate.creates(), 1);
  assert.equal(gate.updates.at(-1).conclusion, "success");
  assert.match(gate.updates.at(-1).output.summary, /1 unresolved thread\(s\); enforced by ruleset/);
  assert.equal(gate.labelsAdded.length, 0);
});

test("reconcile applies needs-human stop-loss label and one-time comment after 2 substantive rounds with unresolved threads", async () => {
  const twoRounds = [
    { user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: "1".repeat(40), submitted_at: "2026-12-30T07:30:00Z", body: "Round 1" },
    { user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "Round 2" },
  ];
  const gate = gateHarness({ pollPending: "1", unresolved: [9], reviewsByPr: { 9: twoRounds } });
  await gate.run();
  assert.equal(gate.updates.at(-1).conclusion, "success");
  assert.deepEqual(gate.labelsAdded, [{ pr: 9, labels: ["needs-human"] }]);
  assert.equal(gate.commentsPosted.length, 1);
  assert.match(gate.commentsPosted[0].body, /agentos-stop-loss/);

  const alreadyFlagged = gateHarness({
    pulls: [{ number: 9, head: { sha: headSha }, draft: false, labels: [{ name: "needs-human" }] }],
    existingComments: [{ body: "<!-- agentos-stop-loss -->\nAlready posted" }],
    unresolved: [9],
    reviewsByPr: { 9: twoRounds },
  });
  await alreadyFlagged.run();
  assert.equal(alreadyFlagged.labelsAdded.length, 0);
  assert.equal(alreadyFlagged.commentsPosted.length, 0);
});

test("reconcile rejects error-placeholder, PENDING, DISMISSED, missing-timestamp, and stale pre-run reviews", async () => {
  for (const reviews of [
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "Copilot encountered an error and was unable to review this pull request." }],
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "Copilot wasn't able to review any files in this pull request." }],
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "PENDING", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "Draft review" }],
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "DISMISSED", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "Looks good" }],
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, body: "Missing timestamp" }],
    [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T07:50:00Z", body: "Older review on same SHA" }],
  ]) {
    const gate = gateHarness({ reviewsByPr: { 9: reviews } });
    await gate.run();
    assert.equal(gate.creates(), 1);
    assert.deepEqual(gate.updates, []);
  }
});

test("reconcile invalidates prior success fail-closed before verifying and restores only when no active PR remains", async () => {
  const broken = gateHarness({
    reviewerError: true,
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "completed", conclusion: "success", output: { summary: "old" } }],
  });
  await assert.rejects(broken.run(), /500 Internal Server Error/);
  assert.equal(broken.updates.length, 1);
  assert.equal(broken.updates[0].status, "in_progress");

  const dismissed = gateHarness({
    reviewsByPr: { 9: [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "DISMISSED", commit_id: headSha, submitted_at: "2026-12-30T08:05:00Z", body: "old" }] },
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "completed", conclusion: "success", output: { summary: "old" } }],
  });
  await dismissed.run();
  assert.equal(dismissed.updates.length, 1);
  assert.equal(dismissed.updates[0].status, "in_progress");

  const merged = gateHarness({
    pulls: [],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "completed", conclusion: "success", output: { summary: "verified" } }],
  });
  await merged.run();
  assert.equal(merged.updates.length, 2);
  assert.equal(merged.updates[0].status, "in_progress");
  assert.equal(merged.updates[1].conclusion, "success");
  assert.equal(merged.updates[1].output.summary, "verified");
});

test("reconcile allows shared-head PRs reviewed across consecutive passing runs while still requiring a latest-run review", async () => {
  const shared = gateHarness({
    pulls: [
      { number: 9, head: { sha: headSha }, draft: false, labels: [] },
      { number: 10, head: { sha: headSha }, draft: false, labels: [] },
    ],
    checks: [
      makeCheck(2, "copilot-pull-request-reviewer", "completed", "success", { started_at: "2026-12-30T08:10:00Z" }),
      makeCheck(1, "copilot-pull-request-reviewer", "completed", "success", { started_at: "2026-12-30T08:00:00Z" }),
    ],
    reviewsByPr: {
      9: [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T08:03:00Z", body: "PR 9 reviewed" }],
      10: [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-12-30T08:12:00Z", body: "PR 10 reviewed" }],
    },
  });
  await shared.run();
  assert.equal(shared.updates.at(-1).conclusion, "success");
  assert.match(shared.updates.at(-1).output.summary, /PR #9/);
  assert.match(shared.updates.at(-1).output.summary, /PR #10/);
});

test("reconcile honors per-SHA requested_after_map, caches trusted provenance, skips 404s, and stays within REST budget", async () => {
  const handoff = gateHarness({
    pollPending: "1",
    requestedAfterMap: JSON.stringify({ [headSha]: 20 }),
    allowSleep: true,
    checkSequence: [
      [makeCheck(20, "copilot-pull-request-reviewer", "completed", "failure")],
      [makeCheck(21, "copilot-pull-request-reviewer", "completed", "success"), makeCheck(20, "copilot-pull-request-reviewer", "completed", "failure")],
    ],
  });
  await handoff.run();
  assert.equal(handoff.sleeps(), 1);
  assert.equal(handoff.updates.at(-1).conclusion, "success");

  const skip404 = gateHarness({ checks: [makeCheck(2), makeCheck(1)], notFound: [2] });
  assert.equal((await skip404.trusted()).map((c) => c.id).join(","), "1");

  const untrusted = gateHarness({ checks: [makeCheck(2)], untrusted: [2] });
  assert.equal((await untrusted.trusted()).length, 0);

  const longPoll = gateHarness({
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(25 * 60 * 1000),
    checks: [makeCheck(1, "copilot-pull-request-reviewer", "in_progress", null)],
  });
  await longPoll.run();
  assert.equal(longPoll.updates.length, 0);
  assert.ok(longPoll.restRequests() <= 60, `expected <= 60 REST requests, got ${longPoll.restRequests()}`);

  const reserveYield = gateHarness({
    pollPending: "1",
    allowSleep: true,
    rateLimitRemaining: 100,
    checks: [makeCheck(1, "copilot-pull-request-reviewer", "in_progress", null)],
  });
  await reserveYield.run();
  assert.equal(reserveYield.sleeps(), 0);
  assert.equal(reserveYield.updates.length, 0);

  const timeoutMissing = gateHarness({
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: "20000",
    checks: [],
  });
  await timeoutMissing.run();
  assert.equal(timeoutMissing.updates.at(-1).conclusion, "failure");
  assert.match(timeoutMissing.updates.at(-1).output.summary, /Timed out waiting for Copilot review/);
});

test("workflow structure enforces single trigger, unified per-SHA concurrency, zero checkout, and CI ready_for_review", () => {
  assert.match(workflow, /workflows: \["CI"\]/);
  assert.match(workflow, /repository_dispatch:\n\s+types: \[copilot-review-gate\]/);
  assert.doesNotMatch(workflow, /workflow_dispatch:/);
  assert.match(workflow, /cron: "\*\/30 \* \* \* \*"/);
  assert.match(workflow, /head_sha: \$\{\{ fromJson\(needs\.autopilot\.outputs\.heads\) \}\}/);
  assert.match(workflow, /group: copilot-review-gate-\$\{\{ matrix\.head_sha \}\}/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout/);
  assert.match(workflow, /expectedHeadOid/);

  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /ready_for_review/);
  assert.match(ci, /for s in .*do bash -n "\$s"; done/);
});
