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
6. **PR review & auto-merge workflow:** Never manually merge PRs. Open a non-draft PR against `main`, enable cloud auto-merge (`gh-as chenxizhang pr merge <num> --repo github.com/chenxizhang/agentos --squash --auto --match-head-commit <sha>`), and return local checkouts to `main`. For standard PRs, rely on the cloud pipeline—CI `test`, Copilot Code Review (including re-review on new pushes), Copilot Agent Merge remediation (review feedback, merge conflicts, failing checks), Copilot approval, squash auto-merge, and automatic head-branch deletion. Human intervention is expected for these exceptions:
   - Copilot submits a non-approving review (`Needs a closer look` / `COMMENTED`) for changes it cannot verify from the checkout alone (such as workflow permissions or external settings) — the repository owner reviews and confirms merge via ruleset bypass when ready.
   - Agent Merge cannot resolve a failing check, merge conflict, or review comment.
   - Pull requests from forks, stacked PRs, or bot-authored PRs (Agent Merge does not enroll them).
   - If another human reviewer is involved, do not merge until Copilot Code Review has also completed on the latest head commit.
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
