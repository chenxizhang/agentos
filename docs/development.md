# AgentOS Development & Release Guide

## Architecture

| Directory | Purpose |
| --- | --- |
| `tui/` | Zero-build Node.js ESM terminal UI backed by `@microsoft/copilot-sdk` |
| `rootfs/` | Files overlaid onto the Ubuntu 26.04.1 LTS WSL rootfs (`/usr/local/bin/agentos`, `/etc/skel/.copilot/settings.json`, skills, OOBE) |
| `build/` | Docker multi-stage build (`dockerfile`), SHA-256 pinned inputs (`artifacts`, `core-artifacts`), `build.sh`, and `pack-tui.sh` |
| `tests/` | Node unit/Canvas tests (`*.test.js`), container launcher check (`launcher.sh`), and real WSL end-to-end verification (`wsl.sh`) |
| `.github/workflows/` | Cloud CI (`ci.yml`), unified Copilot draft promotion and review gate (`copilot-review-gate.yml`), PAT-free `gh-aw` workflows (`weekly-maintenance.md`, `release-coordinator.md` and compiled `*.lock.yml`), automated Core/Full/TUI release (`release.yml`), and Copilot Cloud Agent setup (`copilot-setup-steps.yml`) |

### Security & runtime design

- **Mandatory `bubblewrap` sandbox:** `tui/agent.js` starts Copilot CLI with `--sandbox` and without global `--yolo`. `requestSandboxBypass` is rejected unconditionally in all permission modes (`safe`, `balanced`, `yolo`).
- **Provider modes:** AgentOS supports `cloud` (default, Copilot CAPI + GitHub login), `local` (Ollama/llama.cpp preset at `http://127.0.0.1:11434/v1` + `qwen3:1.7b`), and `custom` OpenAI-compatible/Anthropic/Azure endpoints via `/provider`, with separate persisted `local` and `custom` profiles.
- **Default filesystem policy:** `/etc/skel/.copilot/settings.json` denies `/mnt/c`, `/mnt/d`, and `/mnt/e`, and every SDK session sandbox also denies `~/.config/agentos` so sandboxed agent commands cannot read saved provider API keys or preferences.
- **No sudo in guest:** WSL OOBE creates UID 1000 (`agent`) with no sudo grant.
- **User-scoped overlay updates:** `/usr/local/bin/agentos` runs `~/.local/share/agentos/current/main.js` when present, falling back to `/usr/lib/agentos/tui/main.js`. `tui/update.js` verifies SHA-256 against `checksums.txt` before atomically swapping symlinks. Release overlays include the lockfile-pinned dependencies needed by AgentOS, including the Copilot SDK; update and test the SDK pin when preparing releases. AgentOS uses the spawned-stdio SDK transport and requires the installed Copilot CLI; the overlay does not support the SDK's in-process transport or its optional native Koffi package.
- **Canvas preview limits:** Bounded to 80 directories, 1,500 entries, and 100 recent files; text/code up to 64 KiB; images up to 12 MiB / 16 MP; interactive HTML runs in a sandboxed loopback iframe without network access.

### PR automation limitations

PR promotion and review gating run inside `.github/workflows/copilot-review-gate.yml` using `GITHUB_TOKEN`. Its promotion does not trigger the `ready_for_review` CI event, and auto-merge enabled with `GITHUB_TOKEN` may not trigger the push CI workflow on `main`. Unresolved review threads are enforced in real time by the repository ruleset (`required_review_thread_resolution`), so resolving the final thread merges immediately without re-running CI or waiting for the 30-minute fallback sweep. PRs changing `.github/workflows/ci.yml` are not automatically promoted and require manual promotion.

Manually converting a Copilot PR back to draft permanently opts it out of autopilot promotion, while a `github-actions` rollback after a transient auto-merge setup failure can still be retried.

## Local build and verification

Requirements on Linux x86-64: Docker Engine/BuildKit, Node.js 22+, npm, Bash, GNU tar, gzip, xz, curl, and sha256sum.

```bash
# Install TUI dependencies (no lifecycle scripts)
npm ci --prefix tui --ignore-scripts --omit=optional --no-fund

# Syntax checks & unit tests
for f in tui/*.js; do node --check "$f"; done
for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh; do bash -n "$s"; done
node --test tests/*.test.js

# With agent-browser and Chrome installed locally:
AGENTOS_TEST_BROWSER=1 node --test tests/*.test.js

# Pack the TUI overlay, including installed dependencies
bash build/pack-tui.sh dist/agentos-tui.tar.gz

# Build Core & Full .wsl packages
bash build/build.sh core
bash build/build.sh full

# Offline container launcher checks
docker run --rm --network none -v "$PWD/tests:/tests:ro" agentos-core:local bash /tests/launcher.sh
docker run --rm --network none -v "$PWD/tests:/tests:ro" agentos:local bash /tests/launcher.sh

# Real WSL end-to-end checks (run from WSL with Windows interop enabled)
bash tests/wsl.sh core --browser
bash tests/wsl.sh --browser
```

`tests/wsl.sh` installs a temporary uniquely named WSL distro, verifies Ubuntu 26.04.1 LTS, systemd, `bubblewrap` `/mnt` isolation, P0–P4 TUI modules, PTY overlay launch, optional Chrome automation, persistence across reboot, and unregisters only the temporary distro.

## Pinning and releases

- `build/artifacts` and `build/core-artifacts` pin external tarballs and binaries by SHA-256.
- Core pins the Ubuntu 26.04 amd64 OCI manifest digest in `build/dockerfile`.
- Never commit `dist/` or `.cache/` artifacts to Git.
- **Cloud releases:** Push a `v*` tag or run `.github/workflows/release.yml` via `workflow_dispatch`. Every release publishes:
  - `agentos-amd64.wsl`
  - `agentos-core-amd64.wsl`
  - `agentos-tui.tar.gz`
  - `packages-full.tsv`
  - `packages-core.tsv`
  - `checksums.txt`
- **Latest release convention:** Always publish releases with `--latest` (never `--prerelease`) and keep `Preview` in the title while in preview so GitHub displays the latest release in the repository sidebar.
