# AgentOS Coding Agent Guide

## Project overview

AgentOS (`chenxizhang/agentos`) is an agent-first Ubuntu 26.04.1 LTS WSL workspace with a zero-build Node.js ESM terminal UI (`tui/`) built on `@microsoft/copilot-sdk`.

## Repository layout

- `tui/` — Terminal UI, Copilot SDK integration, Canvas renderer, checkpoints, memory, tasks, and self-updater (native Node ESM, no bundler/transpiler).
- `rootfs/` — Files installed into the WSL image (`/usr/local/bin/agentos`, `/etc/skel/.copilot/settings.json`, skills, OOBE scripts).
- `build/` — `dockerfile`, `build.sh`, `pack-tui.sh`, SHA-256 pinned `artifacts` and `core-artifacts`, and `core-browser`.
- `tests/` — `*.test.js` (Node built-in test runner), `launcher.sh` (container check), `wsl.sh` (real WSL verification).
- `.github/workflows/` — `ci.yml`, `agent-pr-autopilot.yml`, `copilot-review-gate.yml`, `release.yml`, `copilot-setup-steps.yml`.
- `docs/` — Developer documentation (`docs/development.md`).

## Hard invariants

1. **Sandbox integrity:** Never pass `--yolo` globally in `createClient()` (`tui/agent.js`), never remove `--sandbox`, and always reject `requestSandboxBypass` across every permission mode (`safe`, `balanced`, `yolo`).
2. **Zero-build TUI:** Keep `tui/*.js` valid Node.js ESM with no build step. Avoid adding new npm dependencies unless strictly necessary; audit any candidate package for vulnerabilities and install with `--ignore-scripts --omit=optional`.
3. **Overlay compatibility:** `agentos-tui.tar.gz` (packed by `build/pack-tui.sh`) must remain self-contained with `main.js` and `package.json`, and `tui/update.js` must verify SHA-256 against `checksums.txt` before swapping symlinks.
4. **Conventions:** Write all code, comments, and documentation in English. Use lowercase names for English-named files and directories. Keep `readme.md` focused on end users; put maintainer/build details in `docs/development.md`.
5. **GitHub CLI identity:** This is a personal repository (`chenxizhang/agentos`). When running `gh` locally on a shared work machine, use `gh-as chenxizhang` rather than plain `gh`.
6. **PR review & auto-merge workflow:** Never manually merge PRs. Open a non-draft PR against `main`, enable cloud auto-merge (`gh-as chenxizhang pr merge <num> --repo github.com/chenxizhang/agentos --squash --auto --match-head-commit <sha>`), and return local checkouts to `main`. For Copilot cloud agent draft PRs, the trusted `.github/workflows/agent-pr-autopilot.yml` workflow verifies provenance (`dynamic/copilot-swe-agent/copilot` succeeded, trusted CI `test` passed, same-repo non-fork PR with changes and no manual convert-to-draft), promotes the PR to ready for review, enables squash auto-merge pinned to `head.sha`, and hands off to `.github/workflows/copilot-review-gate.yml`. The `main` ruleset enforces CI `test`, `copilot-review-gate`, `required_review_thread_resolution`, and automatic Copilot Code Review on every push (`review_on_push`). The trusted `.github/workflows/copilot-review-gate.yml` workflow verifies via structured GitHub APIs that a genuine `copilot-pull-request-reviewer` run succeeded on `head.sha`, a `copilot-pull-request-reviewer[bot]` review exists for `head.sha`, and zero review threads remain unresolved. If a human approves before Copilot finishes reviewing the current head, auto-merge still waits for the gate to pass; human approval alone does not satisfy it. Once CI and `copilot-review-gate` pass, GitHub auto-merges and deletes the head branch—even when Copilot submits `Needs a closer look` (`COMMENTED`) with zero unresolved threads. Human intervention is expected only for these exceptions:
   - Agent Merge cannot resolve a failing check, merge conflict, or unresolved review thread.
   - Pull requests from forks, stacked PRs, or bot-authored PRs (Agent Merge does not enroll them).
   - Bootstrapping a new trusted `workflow_run` workflow before it exists on `main`.
7. **Release convention:** Publish releases with `--latest` (never `--prerelease`) and include `agentos-tui.tar.gz` plus `checksums.txt`.

## Validation ladder

Run the smallest set of checks covering your changes:

- **TUI / JS changes:**
  ```bash
  for f in tui/*.js; do node --check "$f"; done
  node --test tests/*.test.js
  ```
- **Canvas / browser changes (when `agent-browser` + Chrome are available):**
  ```bash
  AGENTOS_TEST_BROWSER=1 node --test tests/*.test.js
  ```
- **Script / packaging changes:**
  ```bash
  bash -n rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh
  bash build/pack-tui.sh dist/agentos-tui.tar.gz
  ```
- **Image / `rootfs/` / `build/` changes:**
  ```bash
  bash build/build.sh core && bash tests/wsl.sh core --browser
  bash build/build.sh full && bash tests/wsl.sh --browser
  ```
