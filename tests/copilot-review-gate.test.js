import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workflow = readFileSync(new URL("../.github/workflows/copilot-review-gate.yml", import.meta.url), "utf8");
const discoverScript = workflow.split("node - <<'DISCOVER_EOF'\n")[1].split("\n          DISCOVER_EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const discoverDefinitions = discoverScript.slice(0, discoverScript.lastIndexOf("discoverTargets().then"));
const script = workflow.split("node - <<'EOF'\n")[1].split("\n          EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const definitions = script.slice(0, script.lastIndexOf("main().catch"));
const headSha = "a".repeat(40);
const secondHeadSha = "b".repeat(40);

function reviewerCheck(id, status = "completed", conclusion = "success") {
  return {
    id, name: "copilot-pull-request-reviewer", status, conclusion,
    details_url: `https://github.com/chenxizhang/agentos/actions/runs/${id}/job/${id}`,
    check_suite: { id },
  };
}

function makeHeaders(rateLimitHeaders) {
  if (!rateLimitHeaders) return undefined;
  const entries = new Map(Object.entries(rateLimitHeaders).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { get: (name) => entries.get(name.toLowerCase()) ?? null };
}

function discoverHarness({ pulls = [], targetSha = "", rateLimit = null, nowMs = 1_700_000_000_000 } = {}) {
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const core = rateLimit || { limit: 1000, remaining: 950, reset: Math.floor(nowMs / 1000) + 1800 };
  const context = vm.createContext({
    URL, Map, Set, Date: FakeDate,
    require() { return { appendFileSync() {} }; },
    console: { log() {}, error() {} },
    process: { env: { OWNER: "chenxizhang", REPO: "agentos", TARGET_SHA: targetSha }, exit(code) { throw new Error(`exit ${code}`); } },
    async fetch(url) {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/rate_limit")) {
        return { ok: true, status: 200, async json() { return { resources: { core } }; } };
      }
      if (parsed.pathname.endsWith("/graphql")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: pulls.map((pull) => ({
                      isDraft: Boolean(pull.draft),
                      headRefOid: pull.head?.sha,
                      commits: {
                        nodes: [{
                          commit: {
                            statusCheckRollup: {
                              contexts: {
                                pageInfo: { hasNextPage: Boolean(pull.truncatedContexts) },
                                nodes: pull.gateStatus
                                  ? [{
                                    databaseId: pull.gateId || 100,
                                    name: "copilot-review-gate",
                                    status: pull.gateStatus,
                                    conclusion: pull.gateConclusion,
                                    completedAt: pull.gateCompletedAt || null,
                                  }]
                                  : [],
                              },
                            },
                          },
                        }],
                      },
                    })),
                  },
                },
              },
            };
          },
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  vm.runInContext(discoverDefinitions, context);
  return async () => JSON.parse(JSON.stringify(await vm.runInContext("discoverTargets()", context)));
}

function harness({ pulls, pullsSequence = null, checks = [reviewerCheck(1)], checkSequence = null, gateChecks = [], missingReviews = [], unresolved = [],
  untrusted = [], notFound = [], targetSha = "", gateMode = "full", expectedCheckId = "", expectedCompletedAt = "", pollPending = "", pollTimeoutMs = "", provenance = {}, allowSleep = false, apiError = false,
  reviewerError = false, advanceOnReviewerFetch = 0, rateLimitHeaders = null, rateLimitSequence = null } = {}) {
  const updates = [];
  const sleepDelays = [];
  const requestOrder = [];
  let creates = 0;
  let sleeps = 0;
  let checkFetches = 0;
  let workflowFetches = 0;
  let pullFetches = 0;
  let restRequests = 0;
  let fakeNow = 1_700_000_000_000;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  }
  const context = vm.createContext({
    URL, Map, Set, Date: FakeDate,
    console: { log() {}, error() {} },
    process: { env: { OWNER: "chenxizhang", REPO: "agentos", TARGET_SHA: targetSha, GATE_MODE: gateMode, EXPECTED_CHECK_ID: expectedCheckId, EXPECTED_COMPLETED_AT: expectedCompletedAt, POLL_PENDING: pollPending, POLL_TIMEOUT_MS: pollTimeoutMs },
      exit(code) { throw new Error(`exit ${code}`); } },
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
      const currentRateLimit = !isGraphql && rateLimitSequence
        ? rateLimitSequence[Math.min(restRequests, rateLimitSequence.length - 1)]
        : rateLimitHeaders;
      if (!isGraphql) restRequests++;
      const headers = !isGraphql ? makeHeaders(currentRateLimit) : undefined;
      if (apiError && path.includes("/commits/")) {
        return { ok: false, status: 500, headers, async text() { return "Internal Server Error"; } };
      }
      if (reviewerError && path.includes("/commits/") && parsed.searchParams.get("check_name") === "copilot-pull-request-reviewer") {
        return { ok: false, status: 500, headers, async text() { return "Internal Server Error"; } };
      }
      let body;
      if (isGraphql) {
        const number = JSON.parse(options.body).variables.number;
        body = { data: { repository: { pullRequest: { reviewThreads: {
          nodes: [{ isResolved: !unresolved.includes(number) }],
          pageInfo: { hasNextPage: false },
        } } } } };
      } else if (path.endsWith("/pulls")) {
        body = pullsSequence
          ? pullsSequence[Math.min(pullFetches++, pullsSequence.length - 1)]
          : (pulls || [{ number: 9, head: { sha: headSha }, draft: false }]);
      } else if (/\/pulls\/\d+$/.test(path)) {
        body = (pulls || []).find((pull) => pull.number === Number(path.split("/").at(-1)));
      } else if (path.endsWith("/reviews")) {
        const number = Number(path.split("/").at(-2));
        body = missingReviews.includes(number) ? [] : [{
          user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: headSha,
        }];
      } else if (/\/actions\/runs\/\d+$/.test(path)) {
        workflowFetches++;
        const id = Number(path.split("/").at(-1));
        if (notFound.includes(id)) {
          return { ok: false, status: 404, headers, async text() { return "Not Found"; } };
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
        if (isReviewer && checkFetches === 2) fakeNow += advanceOnReviewerFetch;
        body = { check_runs: isReviewer ? currentChecks : gateChecks };
      } else if (options.method === "POST" && path.endsWith("/check-runs")) {
        creates++;
        body = { id: 100 };
      } else if (options.method === "PATCH") {
        updates.push(JSON.parse(options.body));
        body = {};
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return { ok: true, status: 200, headers, async json() { return body; } };
    },
  });
  vm.runInContext(definitions, context);
  return {
    run: () => vm.runInContext("main()", context),
    trusted: () => vm.runInContext(`getTrustedReviewerChecks("${headSha}")`, context),
    updates, creates: () => creates, sleeps: () => sleeps, sleepDelays, requestOrder,
    workflowFetches: () => workflowFetches, restRequests: () => restRequests,
  };
}

test("discover job deduplicates open non-draft heads and filters targeted SHAs", async () => {
  const pulls = [
    { number: 1, draft: true, head: { sha: "c".repeat(40) } },
    { number: 2, draft: false, head: { sha: headSha } },
    { number: 3, draft: false, head: { sha: headSha } },
    { number: 4, draft: false, head: { sha: secondHeadSha } },
    { number: 5, draft: false, head: { sha: "not-a-sha" } },
  ];
  assert.deepEqual(
    await discoverHarness({ pulls })(),
    [
      { head_sha: headSha, mode: "full", expected_check_id: "", expected_completed_at: "" },
      { head_sha: secondHeadSha, mode: "full", expected_check_id: "", expected_completed_at: "" },
    ]
  );
  assert.deepEqual(
    await discoverHarness({ pulls, targetSha: secondHeadSha })(),
    [{ head_sha: secondHeadSha, mode: "full", expected_check_id: "", expected_completed_at: "" }]
  );
  assert.deepEqual(await discoverHarness({ pulls, targetSha: "c".repeat(40) })(), []);
});

test("untargeted discovery spreads full sweep budget, rotates heads, and still invalidates stale passing gates at reserve", async () => {
  const observedCompletedAt = "2026-12-30T07:00:00Z";
  const pulls = ["1", "2", "3", "4", "5", "6"].map((digit, idx) => ({
    number: idx + 1,
    draft: false,
    head: { sha: digit.repeat(40) },
    gateId: 100 + idx,
    gateStatus: idx === 0 ? "COMPLETED" : "IN_PROGRESS",
    gateConclusion: idx === 0 ? "SUCCESS" : null,
    gateCompletedAt: idx === 0 ? observedCompletedAt : null,
  }));
  const nowMs = 1_700_000_000_000;
  const resetIn30m = Math.floor(nowMs / 1000) + 1800;

  // At reserve: full reconciliation stops, but stale passing gates are still invalidated.
  assert.deepEqual(
    await discoverHarness({
      pulls,
      nowMs,
      rateLimit: { limit: 1000, remaining: 200, reset: resetIn30m },
    })(),
    [{ head_sha: "1".repeat(40), mode: "invalidate", expected_check_id: "100", expected_completed_at: observedCompletedAt }]
  );

  // Targeted CI discovery is not blocked by the untargeted sweep cap.
  assert.deepEqual(
    await discoverHarness({
      pulls,
      targetSha: "2".repeat(40),
      nowMs,
      rateLimit: { limit: 1000, remaining: 200, reset: resetIn30m },
    })(),
    [{ head_sha: "2".repeat(40), mode: "full", expected_check_id: "", expected_completed_at: "" }]
  );

  // 20 headroom across 6 remaining 5m windows yields < 1 full head per sweep -> invalidate passing only.
  assert.deepEqual(
    await discoverHarness({
      pulls,
      nowMs,
      rateLimit: { limit: 1000, remaining: 220, reset: resetIn30m },
    })(),
    [{ head_sha: "1".repeat(40), mode: "invalidate", expected_check_id: "100", expected_completed_at: observedCompletedAt }]
  );

  // 120 headroom across 6 remaining 5m windows -> 20 calls/sweep -> 2 full heads/sweep, rotating across buckets.
  const pendingPulls = pulls.map((pull) => ({ ...pull, gateStatus: "IN_PROGRESS", gateConclusion: null }));
  const sliceA = await discoverHarness({
    pulls: pendingPulls,
    nowMs,
    rateLimit: { limit: 1000, remaining: 320, reset: resetIn30m },
  })();
  const sliceB = await discoverHarness({
    pulls: pendingPulls,
    nowMs: nowMs + 5 * 60 * 1000,
    rateLimit: { limit: 1000, remaining: 320, reset: resetIn30m },
  })();
  assert.equal(sliceA.length, 2);
  assert.equal(sliceB.length, 2);
  assert.notDeepEqual(sliceA, sliceB);
});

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
  for (const targetSha of ["", headSha]) {
    const gate = harness({ targetSha, missingReviews: [9] });
    await gate.run();
    assert.equal(gate.creates(), 1);
    assert.equal(gate.sleeps(), 0);
    assert.deepEqual(gate.updates, []);
  }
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
    pollPending: "1",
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

test("only verified workflow provenance is cached and each check still matches its suite", async () => {
  const gate = harness({
    checkSequence: [[reviewerCheck(1)], [{ ...reviewerCheck(1), check_suite: { id: 2 } }]],
  });
  assert.equal((await gate.trusted()).length, 1);
  assert.equal((await gate.trusted()).length, 0);
  assert.equal(gate.workflowFetches(), 1);

  const untrusted = harness({ untrusted: [1] });
  assert.equal((await untrusted.trusted()).length, 0);
  assert.equal((await untrusted.trusted()).length, 0);
  assert.equal(untrusted.workflowFetches(), 2);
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

test("workflow serializes reconciliation per SHA across sweeps and CI runs with read-only Actions access", () => {
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /workflows: \["CI", "Agent PR Autopilot"\]/);
  assert.match(workflow, /repository_dispatch:\n\s+types: \[copilot-review-gate\]/);
  assert.doesNotMatch(workflow, /workflow_dispatch:/);
  assert.match(workflow, /schedule:\n\s+- cron: "\*\/5 \* \* \* \*"/);
  assert.match(workflow, /target: \$\{\{ fromJson\(needs\.discover\.outputs\.targets\) \}\}/);
  assert.match(workflow, /group: copilot-review-gate-sha-\$\{\{ matrix\.target\.head_sha \}\}/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /queue: max/);
  assert.match(workflow, /timeout-minutes: 30/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /checks: read/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /pull-requests: read/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout/);
});

test("poll timeout keeps gate pending for active or review-record-delayed reviewers and fails only when no reviewer started", async () => {
  const active = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(5 * 60 * 1000),
    checks: [reviewerCheck(1, "in_progress", null)],
  });
  await active.run();
  assert.equal(active.updates.length, 0);
  assert.equal(active.sleepDelays[0], 30_000);
  assert.ok(active.sleepDelays.includes(60_000));

  const delayedRecord = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(60_000),
    checks: [reviewerCheck(1, "completed", "success")],
    missingReviews: [9],
  });
  await delayedRecord.run();
  assert.equal(delayedRecord.updates.length, 0);

  const missing = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(30_000),
    checks: [],
  });
  await missing.run();
  assert.equal(missing.updates.at(-1).conclusion, "failure");
  assert.match(missing.updates.at(-1).output.summary, /Timed out waiting for Copilot review/);
});

test("shared REST rate-limit budget paces polling and yields pending at reserve without failing", async () => {
  const resetEpoch = Math.floor(1_700_000_000_000 / 1000) + 1800;
  const paced = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(10 * 60 * 1000),
    checks: [reviewerCheck(1, "in_progress", null)],
    rateLimitSequence: [
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 350, "x-ratelimit-reset": resetEpoch },
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 350, "x-ratelimit-reset": resetEpoch },
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 350, "x-ratelimit-reset": resetEpoch },
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 350, "x-ratelimit-reset": resetEpoch },
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 350, "x-ratelimit-reset": resetEpoch },
      { "x-ratelimit-limit": 1000, "x-ratelimit-remaining": 200, "x-ratelimit-reset": resetEpoch },
    ],
  });
  await paced.run();
  assert.equal(paced.updates.length, 0);
  assert.ok(paced.sleepDelays.length >= 1);
  assert.ok(paced.sleepDelays[0] > 60_000, `expected budget-paced delay > 60s, got ${paced.sleepDelays[0]}`);
});

test("25-minute review stays well within shared repository REST budget", async () => {
  const gate = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pollTimeoutMs: String(25 * 60 * 1000),
    checks: [reviewerCheck(1, "in_progress", null)],
  });
  await gate.run();
  assert.equal(gate.updates.length, 0);
  assert.ok(gate.restRequests() <= 60, `expected <= 60 REST requests per 25m review, got ${gate.restRequests()}`);
});

test("existing in_progress gates skip redundant patches while existing passing gates invalidate fail-closed before fetching", async () => {
  const pendingSweep = harness({
    targetSha: headSha,
    checks: [reviewerCheck(1, "in_progress", null)],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress" }],
  });
  await pendingSweep.run();
  assert.equal(pendingSweep.creates(), 0);
  assert.deepEqual(pendingSweep.updates, []);

  const passingSweep = harness({
    targetSha: headSha,
    checks: [reviewerCheck(1, "completed", "success")],
    gateChecks: [{
      id: 100,
      name: "copilot-review-gate",
      status: "completed",
      conclusion: "success",
      output: { summary: "PR #9: 0 unresolved review thread(s)." },
    }],
  });
  await passingSweep.run();
  assert.equal(passingSweep.creates(), 0);
  assert.equal(passingSweep.updates.length, 2);
  assert.equal(passingSweep.updates[0].status, "in_progress");
  assert.equal(passingSweep.updates[1].conclusion, "success");
  const patchIndex = passingSweep.requestOrder.findIndex((req) => req.startsWith("PATCH /repos/chenxizhang/agentos/check-runs/100"));
  const pullsIndex = passingSweep.requestOrder.findIndex((req) => req.includes("/pulls?state=open"));
  assert.ok(patchIndex >= 0 && pullsIndex > patchIndex, "passing gate must be marked in_progress before fetching PRs");

  const invalidateOnly = harness({
    targetSha: headSha,
    gateMode: "invalidate",
    expectedCheckId: "100",
    expectedCompletedAt: "2026-12-30T07:00:00Z",
    gateChecks: [{
      id: 100,
      name: "copilot-review-gate",
      status: "completed",
      conclusion: "success",
      completed_at: "2026-12-30T07:00:00Z",
      output: { summary: "PR #9: 0 unresolved review thread(s)." },
    }],
  });
  await invalidateOnly.run();
  assert.equal(invalidateOnly.updates.length, 1);
  assert.equal(invalidateOnly.updates[0].status, "in_progress");
  assert.equal(invalidateOnly.restRequests(), 2);

  const newerVerifiedSuccess = harness({
    targetSha: headSha,
    gateMode: "invalidate",
    expectedCheckId: "100",
    expectedCompletedAt: "2026-12-30T07:00:00Z",
    gateChecks: [{
      id: 100,
      name: "copilot-review-gate",
      status: "completed",
      conclusion: "success",
      completed_at: "2026-12-30T07:15:00Z",
      output: { summary: "PR #9: 0 unresolved review thread(s)." },
    }],
  });
  await newerVerifiedSuccess.run();
  assert.deepEqual(newerVerifiedSuccess.updates, []);
});

test("revalidation prevents stale success when a second PR appears on the same head before publishing", async () => {
  const onePr = [{ number: 9, head: { sha: headSha }, draft: false }];
  const twoPrs = [
    { number: 9, head: { sha: headSha }, draft: false },
    { number: 10, head: { sha: headSha }, draft: false },
  ];
  const gate = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    pullsSequence: [onePr, twoPrs],
    unresolved: [10],
  });
  await gate.run();
  assert.equal(gate.updates.length, 1);
  assert.equal(gate.updates[0].conclusion, "failure");
  assert.match(gate.updates[0].output.summary, /PR #10: 1 unresolved/);
});

test("revalidation at the deadline keeps active or newer-passing reviewers pending and fails newer failed reviewers", async () => {
  for (const [status, conclusion] of [
    ["queued", null],
    ["in_progress", null],
    ["completed", "success"],
  ]) {
    const gate = harness({
      targetSha: headSha,
      pollPending: "1",
      pollTimeoutMs: "1",
      checkSequence: [
        [reviewerCheck(1)],
        [reviewerCheck(2, status, conclusion), reviewerCheck(1)],
      ],
      advanceOnReviewerFetch: 1,
    });
    await gate.run();
    assert.deepEqual(gate.updates, []);
  }

  const onePr = [{ number: 9, head: { sha: headSha }, draft: false }];
  const twoPrs = [...onePr, { number: 10, head: { sha: headSha }, draft: false }];
  const changedPrAtDeadline = harness({
    targetSha: headSha,
    pollPending: "1",
    pollTimeoutMs: "1",
    pullsSequence: [onePr, twoPrs],
    checkSequence: [[reviewerCheck(1)], [reviewerCheck(1)]],
    advanceOnReviewerFetch: 1,
  });
  await changedPrAtDeadline.run();
  assert.deepEqual(changedPrAtDeadline.updates, []);

  const failedReplacement = harness({
    targetSha: headSha,
    pollPending: "1",
    pollTimeoutMs: "1",
    checkSequence: [
      [reviewerCheck(1)],
      [reviewerCheck(2, "completed", "failure"), reviewerCheck(1)],
    ],
    advanceOnReviewerFetch: 1,
  });
  await failedReplacement.run();
  assert.equal(failedReplacement.updates.at(-1).conclusion, "failure");
  assert.match(failedReplacement.updates.at(-1).output.summary, /conclusion=failure/);
});

test("sweeps fail expired pending gates only when no reviewer exists while targeted CI uses a fresh per-run deadline", async () => {
  const expiredStart = new Date(1_700_000_000_000 - 30 * 60 * 1000).toISOString();
  const freshStart = new Date(1_700_000_000_000 - 5 * 60 * 1000).toISOString();

  const expiredMissing = harness({
    targetSha: headSha,
    checks: [],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress", started_at: expiredStart }],
  });
  await expiredMissing.run();
  assert.equal(expiredMissing.updates.length, 1);
  assert.equal(expiredMissing.updates[0].conclusion, "failure");
  assert.match(expiredMissing.updates[0].output.summary, /Timed out waiting for Copilot review/);

  const expiredButActive = harness({
    targetSha: headSha,
    checks: [reviewerCheck(1, "in_progress", null)],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress", started_at: expiredStart }],
  });
  await expiredButActive.run();
  assert.deepEqual(expiredButActive.updates, []);

  const expiredDelayedRecord = harness({
    targetSha: headSha,
    checks: [reviewerCheck(1, "completed", "success")],
    missingReviews: [9],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress", started_at: expiredStart }],
  });
  await expiredDelayedRecord.run();
  assert.deepEqual(expiredDelayedRecord.updates, []);

  const unexpiredMissing = harness({
    targetSha: headSha,
    checks: [],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress", started_at: freshStart }],
  });
  await unexpiredMissing.run();
  assert.deepEqual(unexpiredMissing.updates, []);

  const targetedOldPendingGate = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    checkSequence: [[], [reviewerCheck(1, "completed", "success")]],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "in_progress", started_at: expiredStart }],
  });
  await targetedOldPendingGate.run();
  assert.equal(targetedOldPendingGate.sleeps(), 1);
  assert.equal(targetedOldPendingGate.updates.at(-1).conclusion, "success");

  const ciRetryAfterTimeout = harness({
    targetSha: headSha,
    pollPending: "1",
    allowSleep: true,
    checkSequence: [[], [reviewerCheck(1, "completed", "success")]],
    gateChecks: [{ id: 100, name: "copilot-review-gate", status: "completed", conclusion: "failure", started_at: expiredStart }],
  });
  await ciRetryAfterTimeout.run();
  assert.equal(ciRetryAfterTimeout.sleeps(), 1);
  assert.equal(ciRetryAfterTimeout.updates[0].status, "in_progress");
  assert.equal(ciRetryAfterTimeout.updates.at(-1).conclusion, "success");
});

test("unexpected API failures invalidate a reused successful gate and exit non-zero", async () => {
  const broken = harness({ apiError: true });
  await assert.rejects(broken.run(), /exit 1/);

  const staleSuccess = harness({
    targetSha: headSha,
    reviewerError: true,
    gateChecks: [{
      id: 100,
      name: "copilot-review-gate",
      status: "completed",
      conclusion: "success",
      output: { summary: "PR #9: 0 unresolved review thread(s)." },
    }],
  });
  await assert.rejects(staleSuccess.run(), /exit 1/);
  assert.equal(staleSuccess.updates.length, 1);
  assert.equal(staleSuccess.updates[0].status, "in_progress");
});

test("CI workflow accepts ready_for_review events", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /ready_for_review/);
});
