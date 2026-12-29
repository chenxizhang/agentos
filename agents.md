# AgentOS Coding Agent Guide

## Project overview

AgentOS (`chenxizhang/agentos`) is an agent-first Ubuntu 26.04.1 LTS WSL 2 workspace with a zero-build Node.js ESM terminal UI (`tui/`) built on `@microsoft/copilot-sdk`.

## Repository layout

- `tui/` — Terminal UI, Copilot SDK integration, Canvas renderer, checkpoints, memory, tasks, and self-updater (native Node ESM, no bundler/transpiler).
- `rootfs/` — Files installed into the WSL image (`/usr/local/bin/agentos`, `/etc/skel/.copilot/settings.json`, skills, OOBE scripts).
- `build/` — `dockerfile`, `build.sh`, `pack-tui.sh`, SHA-256 pinned `artifacts` and `core-artifacts`, and `core-browser`.
- `tests/` — `*.test.js` (Node built-in test runner), `launcher.sh` (container check), `wsl.sh` (real WSL 2 verification).
- `.github/workflows/` — `ci.yml`, `release.yml`, `copilot-setup-steps.yml`.
- `docs/` — Developer documentation (`docs/development.md`).

## Hard invariants

1. **Sandbox integrity:** Never pass `--yolo` globally in `createClient()` (`tui/agent.js`), never remove `--sandbox`, and always reject `requestSandboxBypass` across every permission mode (`safe`, `balanced`, `yolo`).
2. **Zero-build TUI:** Keep `tui/*.js` valid Node.js ESM with no build step. Avoid adding new npm dependencies unless strictly necessary; audit any candidate package for vulnerabilities and install with `--ignore-scripts --omit=optional`.
3. **Overlay compatibility:** `agentos-tui.tar.gz` (packed by `build/pack-tui.sh`) must remain self-contained with `main.js` and `package.json`, and `tui/update.js` must verify SHA-256 against `checksums.txt` before swapping symlinks.
4. **Conventions:** Write all code, comments, and documentation in English. Use lowercase names for English-named files and directories. Keep `readme.md` focused on end users; put maintainer/build details in `docs/development.md`.
5. **GitHub CLI identity:** This is a personal repository (`chenxizhang/agentos`). When running `gh` locally on a shared work machine, use `gh-as chenxizhang` rather than plain `gh`.
6. **PR review & auto-merge workflow:** Never manually merge PRs; use GitHub cloud auto-merge (`gh pr merge --auto --squash`) only after Copilot Code Review completes on the latest head and its feedback is addressed. The `main` branch ruleset requires CI `test` and 1 approval (with stale approvals dismissed on new pushes), and automatically requests Copilot Code Review on every push. An automatically requested review is not an enforced merge requirement: a human approval can satisfy the approval requirement while Copilot's review is pending. Disable auto-merge before subsequent pushes, then wait for the new head's Copilot review and address its feedback before re-enabling it, unless the latest Copilot review is enforced as a merge requirement. With Copilot auto-approval and Agent Merge enabled, the cloud pipeline can remediate review feedback, conflicts, and failing checks; GitHub merges only when its required reviews and checks are satisfied and deletes the head branch automatically.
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

## Sandbox Gate Note

When testing isolated branch rulesets, ensure repository settings such as `Require approval for workflow runs` and `Allow Copilot to approve pull requests` are reviewed in GitHub Settings.
