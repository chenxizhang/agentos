import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workflow = readFileSync(
  new URL("../.github/workflows/scheduled-maintenance.yml", import.meta.url),
  "utf8"
);
const script = workflow.split("node - <<'MAINT_EOF'\n")[1].split("\n          MAINT_EOF")[0]
  .split("\n").map((line) => line.slice(10)).join("\n");
const definitions = script.slice(0, script.lastIndexOf("main().catch"));

function auditResult({ status = 0, stdout = "", error } = {}) {
  const context = vm.createContext({
    process: {
      env: {
        GH_TOKEN: "",
        COPILOT_ASSIGN_TOKEN: "",
        OWNER: "",
        REPO: "",
        DRY_RUN: "false",
        GITHUB_API_URL: "https://api.github.com",
        NPM_REGISTRY_URL: "https://registry.npmjs.org",
      },
    },
    require(mod) {
      if (mod === "node:fs") {
        return {};
      }
      if (mod === "node:child_process") {
        return { spawnSync: () => ({ status, stdout, error }) };
      }
      throw new Error(`Unexpected module: ${mod}`);
    },
    console: { log() {}, error() {} },
  });
  vm.runInContext(definitions, context);
  return context.checkNpmAudit();
}

test("npm audit treats exit 1 as a vulnerability result and reports moderate+ counts", () => {
  const finding = auditResult({
    status: 1,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: { critical: 1, high: 2, moderate: 3, low: 4, info: 0 } },
    }),
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(finding)),
    {
      area: "TUI security (`tui/package-lock.json`)",
      item: "npm audit",
      current: "1 critical, 2 high, 3 moderate",
      latest: "0 moderate+ vulnerabilities",
    }
  );
});

test("npm audit ignores low and info findings at the moderate audit threshold", () => {
  const finding = auditResult({
    status: 1,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 5, info: 2 } },
    }),
  });
  assert.equal(finding, null);
});

test("npm audit fails closed on invalid severity counts or unexpected exit statuses", () => {
  assert.throws(
    () => auditResult({
      status: 0,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: { critical: "1", high: 0, moderate: 0 } },
      }),
    }),
    /invalid critical vulnerability count/
  );
  assert.throws(
    () => auditResult({
      status: 2,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0 } },
      }),
    }),
    /unexpected status 2/
  );
});

test("npm audit requires critical, high, and moderate counts", () => {
  for (const missing of ["critical", "high", "moderate"]) {
    const vulnerabilities = { critical: 0, high: 0, moderate: 0 };
    delete vulnerabilities[missing];
    assert.throws(
      () => auditResult({
        status: 0,
        stdout: JSON.stringify({ metadata: { vulnerabilities } }),
      }),
      new RegExp(`missing ${missing} vulnerability count`)
    );
  }
});

test("npm audit rejects negative, fractional, and null actionable counts", () => {
  for (const [severity, value] of [
    ["critical", -1],
    ["high", 1.5],
    ["moderate", null],
  ]) {
    const vulnerabilities = { critical: 0, high: 0, moderate: 0 };
    vulnerabilities[severity] = value;
    assert.throws(
      () => auditResult({
        status: 0,
        stdout: JSON.stringify({ metadata: { vulnerabilities } }),
      }),
      new RegExp(`invalid ${severity} vulnerability count`)
    );
  }
});

test("main fails closed and does not mutate issues for npm audit status 2 while SDK has a separate finding", async () => {
  const mutations = [];
  const context = vm.createContext({
    URL, Set, AbortSignal,
    console: { log() {}, error() {} },
    require(mod) {
      if (mod === "node:fs") {
        return {
          readFileSync(path) {
            if (path.endsWith("package.json")) {
              return JSON.stringify({ dependencies: { "@microsoft/copilot-sdk": "2.0.16" } });
            }
            return [
              "copilot https://github.com/github/copilot-cli/releases/download/v1.0.129/copilot",
              "gh https://github.com/cli/cli/releases/download/v2.108.0/gh",
              "browser https://github.com/vercel-labs/agent-browser/releases/download/v0.45.1/browser",
            ].join("\n");
          },
        };
      }
      if (mod === "node:child_process") {
        return {
          spawnSync: () => ({
            status: 2,
            stdout: JSON.stringify({
              metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0 } },
            }),
          }),
        };
      }
      throw new Error(`Unexpected module: ${mod}`);
    },
    process: {
      env: {
        GH_TOKEN: "test-token",
        COPILOT_ASSIGN_TOKEN: "",
        OWNER: "chenxizhang",
        REPO: "agentos",
        DRY_RUN: "false",
        GITHUB_API_URL: "https://api.github.com",
        NPM_REGISTRY_URL: "https://registry.npmjs.org",
      },
      exit(code) { throw new Error(`exit ${code}`); },
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      if (parsed.hostname === "registry.npmjs.org") {
        return { ok: true, status: 200, async json() { return { version: "2.1.0" }; } };
      }
      if (parsed.pathname.endsWith("/releases/latest")) {
        const latest = {
          "github/copilot-cli": "v1.0.129",
          "cli/cli": "v2.108.0",
          "vercel-labs/agent-browser": "v0.45.1",
        };
        const repoKey = parsed.pathname.split("/").slice(2, 4).join("/");
        return { ok: true, status: 200, async json() { return { tag_name: latest[repoKey] }; } };
      }
      if (parsed.pathname.endsWith("/issues") && (!options.method || options.method === "GET")) {
        return { ok: true, status: 200, async json() { return []; } };
      }
      if (/\/issues$/.test(parsed.pathname) && options.method === "POST") {
        mutations.push(JSON.parse(options.body));
        return { ok: true, status: 201, async json() { return { number: 99, assignees: [] }; } };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  vm.runInContext(definitions, context);
  await assert.rejects(
    vm.runInContext("main()", context),
    /exit 1/
  );
  assert.equal(mutations.length, 0);
});
