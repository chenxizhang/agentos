# AgentOS Coding Agent Guide

## Project overview

AgentOS (`chenxizhang/agentos`) is an agent-first Ubuntu 26.04.1 LTS WSL workspace with a zero-build Node.js ESM terminal UI (`tui/`) built on `@microsoft/copilot-sdk`.

## Repository layout

- `tui/` — Terminal UI, Copilot SDK integration, Canvas renderer, checkpoints, memory, tasks, and self-updater (native Node ESM, no bundler/transpiler).
- `rootfs/` — Files installed into the WSL image (`/usr/local/bin/agentos`, `/etc/skel/.copilot/settings.json`, skills, OOBE scripts).
- `build/` — `dockerfile`, `build.sh`, `pack-tui.sh`, SHA-256 pinned `artifacts` and `core-artifacts`, and `core-browser`.
- `scripts/` — Validation and maintenance scripts (`validate.sh`, `maintenance-audit.mjs`, `pr.sh`).
- `tests/` — `*.test.js` (Node built-in test runner), `launcher.sh` (container check), `wsl.sh` (real WSL verification).
- `.github/workflows/` — `ci.yml`, `copilot-review-gate.yml` (unified Copilot draft promotion + review gate), `weekly-maintenance.yml` (deterministic zero-AIC weekly audit), `release.yml`, `copilot-setup-steps.yml`.
- `.github/instructions/` — Scoped Copilot review, TUI security, and workflow instructions (`code-review`, `tui-security`, `workflows`).
- `.github/issue_template.md` — Structured issue template for agent-ready tasks.
- `docs/` — Developer documentation (`docs/development.md`).

## Hard invariants

1. **Sandbox integrity:** Never pass `--yolo` globally in `createClient()` (`tui/agent.js`), never remove `--sandbox`, and always reject `requestSandboxBypass` across every permission mode (`safe`, `balanced`, `yolo`).
2. **Zero-build TUI:** Keep `tui/*.js` valid Node.js ESM with no build step. Avoid adding new npm dependencies unless strictly necessary; audit any candidate package for vulnerabilities and install with `--ignore-scripts --omit=optional`.
3. **Overlay compatibility:** `agentos-tui.tar.gz` (packed by `build/pack-tui.sh`) must remain self-contained with `main.js` and `package.json`, and `tui/update.js` must verify SHA-256 against `checksums.txt` before swapping symlinks.
4. **Conventions:** Write all code, comments, and documentation in English. Use lowercase names for English-named files and directories. Keep `readme.md` focused on end users; put maintainer/build details in `docs/development.md`.
5. **PR scope & stop-loss:** Keep each PR small and single-purpose (target ≤ ~300 lines across minimal files) and run the applicable validation ladder commands before pushing. Cap automated review-fix iterations at **2 rounds** per PR; if unresolved threads remain after 2 rounds, stop iterating automatically (`copilot-review-gate.yml` applies `needs-human`) so a human can resolve non-blocking threads or split the PR.
6. **Cloud review & auto-merge contract:** Open non-draft PRs against `main` with squash auto-merge enabled rather than merging manually. The `main` ruleset enforces CI `test`, `copilot-review-gate`, `required_review_thread_resolution`, and automatic Copilot Code Review (`review_on_push`). `.github/workflows/copilot-review-gate.yml` promotes verified Copilot cloud agent draft PRs (same-repo, passing CI, unchanged `.github/workflows/ci.yml`, non-`[WIP]`, no manual convert-to-draft), enables squash auto-merge pinned to `head.sha`, and passes `copilot-review-gate` once a substantive Copilot review lands; GitHub then auto-merges immediately when zero review threads remain unresolved. Assign autonomous cloud issues to Copilot rather than third-party bot-authored agents.
7. **Release convention:** Publish releases with `--latest` (never `--prerelease`) and include `agentos-tui.tar.gz` plus `checksums.txt`.

## Validation ladder

Run the smallest set of checks covering your changes:

- **TUI / JS / scripts quick check:**
  ```bash
  bash scripts/validate.sh
  ```
- **Canvas / browser changes (when `agent-browser` + Chrome are available):**
  ```bash
  AGENTOS_TEST_BROWSER=1 node --test tests/*.test.js
  ```
- **Packaging changes:**
  ```bash
  bash build/pack-tui.sh dist/agentos-tui.tar.gz
  ```
- **Image / `rootfs/` / `build/` changes:**
  ```bash
  bash build/build.sh core && bash tests/wsl.sh core --browser
  bash build/build.sh full && bash tests/wsl.sh --browser
  ```
