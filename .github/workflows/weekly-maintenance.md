---
description: "Weekly PAT-free dependency, security, and pinned-artifact maintenance audit for AgentOS"
on:
  schedule: weekly on monday
  workflow_dispatch:

permissions:
  contents: read
  issues: read
  actions: read
  copilot-requests: write

engine: copilot

timeout-minutes: 10

checkout:
  ref: main

steps:
  - name: Run deterministic maintenance audit
    env:
      GH_TOKEN: ${{ github.token }}
    run: node scripts/maintenance-audit.mjs /tmp/gh-aw/agent/audit-report.json

network: {}

tools:
  github:
    toolsets: [issues]
  bash:
    - "cat /tmp/gh-aw/agent/audit-report.json"

safe-outputs:
  create-issue:
    title-prefix: "[maintenance] "
    labels: [agent-ready]
    max: 1
  update-issue:
    target: "*"
    required-title-prefix: "[maintenance] "
    required-labels: [agent-ready]
    body: true
    max: 1
  close-issue:
    target: "*"
    required-title-prefix: "[maintenance] "
    required-labels: [agent-ready]
    max: 1
  noop:
    report-as-issue: false
---

# Weekly AgentOS Maintenance Audit

Manage the single rolling maintenance issue for `chenxizhang/agentos` strictly from the pre-validated deterministic audit report at `/tmp/gh-aw/agent/audit-report.json`.

## Procedure

1. Read `/tmp/gh-aw/agent/audit-report.json`. It contains only schema-validated fields: `findings` (each with `area`, `item`, `current`, `latest`), `hasArtifactUpdates` (boolean), and `errors` (array of strings).
2. If `errors` is non-empty:
   - Call `report_incomplete` summarizing the failed checks.
   - Do **not** create, update, or close any maintenance issue.
3. Use `list_issues` with `state: "OPEN"`, `labels: ["agent-ready"]`, and `fields: ["number", "title"]` to check whether an open issue whose title starts with `[maintenance] ` already exists. Do not read issue bodies.
4. Apply the exact lifecycle transition:
   - **No findings (`findings` is empty) and no open `[maintenance] ` issue:** call `noop` with a brief confirmation that all tracked dependencies and pinned artifacts are current.
   - **No findings (`findings` is empty) and an open `[maintenance] ` issue exists:** call `close_issue` on that issue noting all tracked updates are now resolved on `main`.
   - **Findings exist and no open `[maintenance] ` issue exists:** call `create_issue` with title `Update dependencies and pinned artifacts` (prefix `[maintenance] ` is added automatically).
   - **Findings exist and an open `[maintenance] ` issue exists:** call `update_issue` with that existing `issue_number`, `operation: "replace"`, and the full new `body` so there is always at most one rolling maintenance issue.

## Issue body format (matching `.github/issue_template.md`)

Include these exact sections:
- `## Goal` — one concise sentence stating the updates to apply.
- `## Detected updates` — Markdown table (`Area | Package / Artifact | Current | Target`) populated exclusively from `findings` in `/tmp/gh-aw/agent/audit-report.json`.
- `## Scope and non-goals` — keep each PR <= 300 lines; split TUI dependency updates from `build/artifacts` updates; audit npm packages and install with `npm install --prefix tui --ignore-scripts --omit=optional`; recompute SHA-256 digests when updating `build/artifacts`.
- `## Acceptance criteria` — concrete checkboxes for each item in `findings`.
- `## Validation` — checkboxes from `agents.md`:
  - `for f in tui/*.js; do node --check "$f"; done`
  - `node --test tests/*.test.js`
  - `bash build/pack-tui.sh dist/agentos-tui.tar.gz`
  - When `hasArtifactUpdates` is `true`, explicitly add maintainer checkboxes for both `bash build/build.sh core && bash tests/wsl.sh core --browser` and `bash build/build.sh full && bash tests/wsl.sh --browser` before merging.
- End with one short note that the maintainer can assign this issue to Copilot to start an autonomous PR.
