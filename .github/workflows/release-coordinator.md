---
description: "Autonomous PAT-free gh-aw coordinator that validates main and dispatches Release with auto preview tagging"
on:
  schedule: weekly on friday
  workflow_dispatch:
    inputs:
      dry_run:
        description: "Evaluate release readiness without dispatching Release"
        required: false
        type: boolean
        default: false

permissions:
  contents: read
  actions: read
  copilot-requests: write

engine: copilot

timeout-minutes: 15

concurrency:
  group: "gh-aw-release-coordinator"
  cancel-in-progress: false
  job-discriminator: "${{ github.run_id }}"

checkout:
  ref: main
  fetch-depth: 0

steps:
  - name: Check release readiness and validate main
    env:
      DRY_RUN: ${{ inputs.dry_run || false }}
    run: node scripts/release-check.mjs /tmp/gh-aw/agent/release-readiness.json

network: {}

tools:
  github: false
  bash:
    - "cat /tmp/gh-aw/agent/release-readiness.json"

safe-outputs:
  dispatch-workflow:
    workflows: [release]
    max: 1
  noop:
    report-as-issue: false
---

# Release Coordinator

Decide whether to dispatch `.github/workflows/release.yml` for `chenxizhang/agentos` strictly from the pre-validated deterministic readiness report at `/tmp/gh-aw/agent/release-readiness.json`.

## Procedure

1. Read `/tmp/gh-aw/agent/release-readiness.json` using `cat /tmp/gh-aw/agent/release-readiness.json`.
2. Apply the exact decision table:
   - **If `testsPassed` is `false`:** call `report_incomplete` stating `failedStep` and `reason`. Do **not** dispatch `release`.
   - **If `ready` is `false` or `dryRun` is `true`:** call `noop` with a brief summary including `latestTag`, `nextTag`, `commitsAhead`, `dryRun`, and `reason`. Do **not** dispatch `release`.
   - **If `ready` is `true`, `testsPassed` is `true`, `hasImageChanges` is `false`, and `dryRun` is `false`:** call the `release` safe-output tool with flat arguments `{ "ref": "refs/heads/main", "tag": "<nextTag>" }` from the report (omitting `title` so `release.yml` formats `AgentOS Preview <N>` automatically).
