# AgentOS Coding Agent Guide

## Project overview

AgentOS (`chenxizhang/agentos`) is an agent-first Ubuntu 26.04.1 LTS WSL workspace with a zero-build Node.js ESM terminal UI (`tui/`) built on `@microsoft/copilot-sdk`.

## Repository layout

- `tui/` — Terminal UI, Copilot SDK integration, Canvas renderer, checkpoints, memory, tasks, and self-updater (native Node ESM, no bundler/transpiler).
- `rootfs/` — Files installed into the WSL image (`/usr/local/bin/agentos`, `/etc/skel/.copilot/settings.json`, skills, OOBE scripts).
- `build/` — `dockerfile`, `build.sh`, `pack-tui.sh`, SHA-256 pinned `artifacts` and `core-artifacts`, and `core-browser`.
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
5. **GitHub CLI identity:** This is a personal repository (`chenxizhang/agentos`). When running `gh` locally on a shared work machine, use `gh-as chenxizhang` rather than plain `gh`. Keep repository-local `git config user.email` set to your personal GitHub-attributed email so commits are attributed properly.
6. **PR discipline, tiered review & convergence stop-loss:** Default cloud Copilot Code Review to **Balanced** effort (reserve **Max** for critical architecture or security PRs) and keep turnaround fast through proportionate local discipline:
   - **Small, single-purpose PRs:** Keep each PR focused on one cohesive change (target ≤ ~300 lines changed across minimal files). For larger multi-part work, split changes into dependent PRs with Copilot CLI's built-in `pr-stack` skill rather than opening monolithic PRs.
   - **Tiered local validation & pre-review:** Always run the applicable validation ladder commands before pushing (`bash scripts/validate.sh` for TUI/script changes). Use `rubber-duck` primarily to critique **plans before implementing** non-trivial architecture or security-boundary changes; run `/review` or `/security-review` pre-PR only for medium/high-risk code (sandbox, subprocesses, credentials, workflows, >150 lines), and skip local AI review for trivial docs, config, or small surgical fixes.
   - **Prefer built-in PR tooling:** Prefer Copilot CLI's built-in `/pr` subcommands (`/pr create`, `/pr fix`, `/pr agentmerge`) and `pr-stack` skill over custom PR automation; use `scripts/pr.sh` (`gh-as chenxizhang`) when operating this personal repository on a shared work machine whose default `gh` identity is a work account.
   - **Two-round convergence stop-loss:** Cap automated review-fix iterations (including Agent Merge) at **2 rounds** per PR. If a PR still has open review threads after 2 rounds, stop iterating automatically—either split the PR into smaller changes or apply human judgment to resolve out-of-scope / non-blocking threads.
7. **PR review & auto-merge workflow:** Never manually merge PRs. Open a non-draft PR against `main`, enable cloud auto-merge (`gh-as chenxizhang pr merge <num> --repo github.com/chenxizhang/agentos --squash --auto --match-head-commit <sha>`), and return local checkouts to `main`. The trusted `.github/workflows/copilot-review-gate.yml` workflow runs once on passing pull-request `CI` completions (plus a 30-minute fallback `schedule` sweep and on-demand `repository_dispatch` with event type `copilot-review-gate`) in two least-privilege jobs:
   - `autopilot` promotes completed Copilot cloud agent draft PRs after verifying provenance (`dynamic/copilot-swe-agent/copilot` succeeded on `head.sha`, trusted CI `test` passed, `.github/workflows/ci.yml` unchanged vs base, same-repo non-fork PR with changes and no manual convert-to-draft), enables squash auto-merge pinned to `head.sha`, and requests Copilot review if needed.
   - `reconcile` verifies via structured GitHub APIs that a genuine `copilot-pull-request-reviewer` run succeeded on `head.sha` and a substantive (non-error) `copilot-pull-request-reviewer[bot]` review record landed for `head.sha`, then passes the `copilot-review-gate` check (polling up to 25 minutes on targeted CI runs). Native ruleset `required_review_thread_resolution` enforces unresolved review threads in real time so resolving the last thread triggers auto-merge immediately without waiting for cron. When a PR still has unresolved threads after 2 substantive Copilot review rounds, `reconcile` applies the `needs-human` label and posts a one-time stop-loss reminder.
   The `main` ruleset enforces CI `test`, `copilot-review-gate`, `required_review_thread_resolution`, and automatic Copilot Code Review on every push (`review_on_push`). Human approval alone does not bypass `copilot-review-gate`. Once CI and `copilot-review-gate` pass and zero review threads remain unresolved, GitHub auto-merges and deletes the head branch—even when Copilot submits `Needs a closer look` (`COMMENTED`). Human intervention is expected only for these exceptions:
   - Agent Merge cannot resolve a failing check, merge conflict, or unresolved review thread (or hits the 2-round `needs-human` stop-loss).
   - Pull requests from forks, stacked PRs, or bot-authored PRs (Agent Merge does not enroll them; assign cloud issues to Copilot rather than third-party bot-authored agents so autopilot and Agent Merge work end-to-end).
   - Bootstrapping a new trusted `workflow_run` workflow before it exists on `main`.
8. **Release convention:** Publish releases with `--latest` (never `--prerelease`) and include `agentos-tui.tar.gz` plus `checksums.txt`.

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
  for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh; do bash -n "$s"; done
  bash build/pack-tui.sh dist/agentos-tui.tar.gz
  ```
- **Image / `rootfs/` / `build/` changes:**
  ```bash
  bash build/build.sh core && bash tests/wsl.sh core --browser
  bash build/build.sh full && bash tests/wsl.sh --browser
  ```
