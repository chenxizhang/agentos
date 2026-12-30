import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const releaseWorkflow = readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8",
);

function loadReleaseResolver() {
  const resolveScript = releaseWorkflow
    .split("node - <<'RESOLVE_EOF'\n")[1]
    .split("\n          RESOLVE_EOF")[0]
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
  const resolveDefs = resolveScript.slice(0, resolveScript.lastIndexOf("main();"));
  const context = vm.createContext({
    require() {
      return {};
    },
    console: { log() {}, error() {} },
    process: { env: {} },
  });
  vm.runInContext(resolveDefs, context);
  return {
    resolve: (opts) => ({ ...context.resolveReleaseMetadata(opts) }),
    context,
  };
}

function inspectRemoteTagAtResolve({ status, stdout = "" }) {
  const resolveScript = releaseWorkflow
    .split("node - <<'RESOLVE_EOF'\n")[1]
    .split("\n          RESOLVE_EOF")[0]
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
  const defs = resolveScript.slice(0, resolveScript.lastIndexOf("main();"));
  const context = vm.createContext({
    require(mod) {
      if (mod === "node:child_process") {
        return {
          execFileSync() {
            return "";
          },
          spawnSync() {
            return { status, stdout };
          },
        };
      }
      return {};
    },
    console: { log() {}, error() {} },
    process: { env: {} },
  });
  vm.runInContext(defs, context);
  return (tag, target, eventName) => context.inspectRemoteTag(tag, target, eventName);
}

test("release workflow supports explicit dispatch tags and queues concurrent runs", () => {
  const { resolve } = loadReleaseResolver();

  assert.deepEqual(
    resolve({
      eventName: "workflow_dispatch",
      refName: "main",
      inputTag: " v1.2.3-preview.4 ",
      inputTitle: "",
      listTags: () => [],
      isAncestor: () => true,
      commitsSince: () => 1,
    }),
    {
      tag: "v1.2.3-preview.4",
      version: "1.2.3-preview.4",
      title: "AgentOS Preview 4",
    },
  );

  assert.deepEqual(
    resolve({
      eventName: "push",
      refName: "v2.0.0",
      inputTag: "v9.9.9",
      inputTitle: "Tagged release",
      listTags: () => [],
      isAncestor: () => true,
      commitsSince: () => 0,
    }),
    {
      tag: "v2.0.0",
      version: "2.0.0",
      title: "Tagged release",
    },
  );

  assert.match(
    releaseWorkflow,
    /concurrency:\n\s+group: release\n\s+cancel-in-progress: false\n\s+queue: max/,
  );
});

test("tag-push resolution requires a remote tag but dispatch resolution may use an absent new tag", () => {
  const target = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  const pushAbsent = inspectRemoteTagAtResolve({ status: 2 });
  assert.throws(
    () => pushAbsent("v1.2.3", target, "push"),
    /Remote tag v1\.2\.3 is missing for the tag-push event/,
  );

  const dispatchAbsent = inspectRemoteTagAtResolve({ status: 2 });
  const absent = dispatchAbsent("v1.2.3", target, "workflow_dispatch");
  assert.equal(absent.exists, false);
  assert.equal(absent.buildSha, target);

  const pushChanged = inspectRemoteTagAtResolve({
    status: 0,
    stdout: `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v1.2.3\n`,
  });
  assert.throws(
    () => pushChanged("v1.2.3", target, "push"),
    /Existing remote tag v1\.2\.3 resolves/,
  );

  const pushAnnotated = inspectRemoteTagAtResolve({
    status: 0,
    stdout: `1111111111111111111111111111111111111111 refs/tags/v1.2.3\n${target} refs/tags/v1.2.3^{}\n`,
  });
  const annotated = pushAnnotated("v1.2.3", target, "push");
  assert.equal(annotated.exists, true);
  assert.equal(annotated.buildSha, target);

  const lookupFailure = inspectRemoteTagAtResolve({ status: 128 });
  assert.throws(
    () => lookupFailure("v1.2.3", target, "workflow_dispatch"),
    /Unable to verify remote tag v1\.2\.3.*128/,
  );
});

function extractedTagVerification() {
  return releaseWorkflow
    .split("# BEGIN REMOTE TAG VERIFICATION\n")[1]
    .split("          # END REMOTE TAG VERIFICATION")[0];
}

function runTagVerification({
  status = "0",
  output = "",
  wasExisting = "false",
  buildSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  target = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
} = {}) {
  const script = `
set -u
TAG="v1.2.3"
TITLE="AgentOS v1.2.3"
RELEASE_TARGET="${target}"
TAG_WAS_EXISTING="${wasExisting}"
TAG_BUILD_SHA="${buildSha}"
git() {
  if [[ "$1" == "ls-remote" ]]; then
    printf '%b' "$MOCK_OUTPUT"
    return "$MOCK_STATUS"
  fi
  if [[ "$1" == "fetch" ]]; then return 0; fi
  if [[ "$1" == "rev-parse" ]]; then printf '%s\\n' "$RELEASE_TARGET"; return 0; fi
  return 0
}
gh() {
  if [[ "$1" == "release" && "$2" == "view" ]]; then return 1; fi
  printf 'GH_ACTION:%s\\n' "$*"
  return 0
}
${extractedTagVerification()}
`;
  return spawnSync("bash", ["-s"], {
    cwd: new URL("..", import.meta.url).pathname,
    input: script,
    encoding: "utf8",
    env: {
      ...process.env,
      MOCK_STATUS: status,
      MOCK_OUTPUT: output,
    },
  });
}

test("tag verification executes lightweight and annotated tag lookup behavior", () => {
  const target = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  const lightweight = runTagVerification({
    target,
    output: `${target} refs/tags/v1.2.3\n`,
  });
  assert.equal(lightweight.status, 0, lightweight.stderr);
  assert.match(lightweight.stdout, /GH_ACTION:release create v1\.2\.3/);

  const annotated = runTagVerification({
    target,
    output: `1111111111111111111111111111111111111111 refs/tags/v1.2.3\n${target} refs/tags/v1.2.3^{}\n`,
    wasExisting: "true",
  });
  assert.equal(annotated.status, 0, annotated.stderr);
  assert.match(annotated.stdout, /GH_ACTION:release create v1\.2\.3/);
});

test("tag verification rejects changed, disappearing, and failed tag lookups", () => {
  const target = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  const changed = runTagVerification({
    target,
    output: `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v1.2.3\n`,
    wasExisting: "true",
  });
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /remote tag changed during the build/);
  assert.doesNotMatch(changed.stdout, /GH_ACTION:/);

  const disappeared = runTagVerification({
    target,
    status: "2",
    wasExisting: "true",
  });
  assert.notEqual(disappeared.status, 0);
  assert.match(disappeared.stderr, /existing remote tag disappeared/);
  assert.doesNotMatch(disappeared.stdout, /GH_ACTION:/);

  const missing = runTagVerification({
    target,
    status: "2",
  });
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stdout, /GH_ACTION:release create v1\.2\.3/);

  const lookupFailure = runTagVerification({
    target,
    status: "128",
  });
  assert.notEqual(lookupFailure.status, 0);
  assert.match(lookupFailure.stderr, /Unable to verify remote tag v1\.2\.3.*128/);
  assert.doesNotMatch(lookupFailure.stdout, /GH_ACTION:/);
});
