# AgentOS for WSL

An agent-first **Ubuntu 26.04.1 LTS** workspace for Windows (WSL x64), powered by the GitHub Copilot SDK. Open it and describe what you want—with built-in `bubblewrap` sandboxing, automatic `/undo` checkpoints, live Canvas preview, and one-command self-updates.

> **Preview notice:** AgentOS is a personal preview, not an official Ubuntu, Microsoft, or GitHub product.

## Choose an edition

| Edition | Windows name | Size | Best for | Installer |
| --- | --- | --- | --- | --- |
| **Core** | `AgentOS-Core` | ~326 MB | Fast, lightweight agent workflows & dev (`uv`, `fd`, no Snap/GPU stack) | `agentos-core-amd64.wsl` |
| **Full** | `AgentOS` | ~705 MB | Full Canonical Ubuntu 26.04.1 LTS WSL environment | `agentos-amd64.wsl` |

Both editions include the same AgentOS terminal UI, Copilot CLI, GitHub CLI (`gh`), `bubblewrap` sandbox, Node.js, Git, Python `venv`, `systemd` user timers, and `agent-browser`.

## Quick start (brand-new Windows PC)

**Requirements:** Windows 10/11 (x64) with WSL (2.4.4+) and Windows Edge.
A GitHub account with Copilot access is used in the default `cloud` mode (optional when switching to `/provider local` or `/provider custom`).

1. **Enable WSL (first-time setup):** On a brand-new Windows PC without WSL, open **PowerShell as Administrator** and run:
   ```powershell
   wsl --install --no-distribution
   ```
   **Restart your computer** after this finishes—Windows requires a reboot the first time WSL is enabled.

   If WSL is already installed, make sure it is updated to 2.4.4+ (required for `.wsl` packages):
   ```powershell
   wsl --update
   ```
2. **Download & verify:** Get `agentos-core-amd64.wsl` (or `agentos-amd64.wsl`) and `checksums.txt` from [Releases](https://github.com/chenxizhang/agentos/releases). Verify the SHA-256 in PowerShell, compare it against the matching filename in `checksums.txt`, and do not install if the hashes differ:
   ```powershell
   Get-FileHash .\agentos-core-amd64.wsl
   ```
3. **Install & launch:** Double-click the `.wsl` file, or run in PowerShell:
   ```powershell
   wsl --install --from-file .\agentos-core-amd64.wsl
   ```
   AgentOS sets up the `agent` account automatically and launches directly into the AgentOS terminal UI. Sign in via Edge when prompted (or, once your own local/custom OpenAI-compatible server is running, switch with `/provider local` or `/provider custom`), then type any request in any language—for example:
   > *Create a sample expense CSV, summarize it by category, verify the totals, and preview the report.*

   To open AgentOS again later, launch **AgentOS-Core** (or **AgentOS**) from Windows Terminal or Start, or run `wsl -d AgentOS-Core`.

Your files persist in `\\wsl.localhost\AgentOS-Core\home\agent\workspace` (or `AgentOS` for Full).

## Everyday commands

Press `/` or `F1` / `Ctrl+P` to open the command palette at any time.

| Command / Shortcut | What it does |
| --- | --- |
| `/provider` | Switch model provider mode: `cloud` (default), `local` (Ollama/llama.cpp), or `custom` OpenAI-compatible endpoint |
| `/local` | Install, start, stop, check status, or pull/remove models for the local Ollama server (no `sudo`) |
| `/model` | Switch model id (cloud catalog in `cloud` mode, endpoint model id in `local/custom`) |
| `/effort` | Set reasoning effort (`auto`, `low`, `medium`, `high`, `xhigh`) |
| `/harness` | Switch between `freehand` (default minimal harness) and `standard` |
| `/permission` | Switch sandbox permission mode: `safe`, `balanced`, or `yolo` (default) |
| `/undo` | Preview and restore workspace files from automatic pre-turn checkpoints |
| `/memory` | View, add, search, or forget persistent preferences (`~/.config/agentos/memory.md`) |
| `/tasks` | View and manage SDK background tasks and `systemd --user` timers |
| `/diff`, `/diff canvas` | View colorized unstaged `git diff` inline or in Canvas |
| `/update` | Check the latest release and Copilot SDK version, `/update apply` the verified runtime (including its tested SDK), or `/update rollback` |
| `@file` | Fuzzy-autocomplete workspace files directly in the prompt |
| `/canvas`, `F8` | Toggle live split-pane preview (Markdown, code, images, scrollable HTML) |
| `/interact`, `F4` | Run interactive local HTML preview in Canvas (`F5` reload, `F10` fullscreen) |
| `/resume`, `/copy` | Restore a previous session / copy the last answer as Markdown |
| `Ctrl+C` / `Ctrl+D` | Cancel active turn or clear input / exit on empty prompt |

**Tips:**
- Pasting Windows paths (`\\wsl.localhost\...` or `C:\...`) automatically converts them to Linux/workspace paths.
- Windows drives (`/mnt/c`, `/mnt/d`, `/mnt/e`) are denied inside the `bubblewrap` sandbox by default; copy files into `~/workspace` to work on them safely.
- Say **install browser** once to download headless Chrome for `agent-browser` and HTML Canvas previews.
- Local mode defaults to `http://127.0.0.1:11434/v1` and model `qwen3:1.7b`. Run `/local install` (or type `install ollama`), `/local start` (or `ollama serve`), and `/local pull qwen3:1.7b` right inside AgentOS (no `sudo`, SHA-256 verified), then switch with `/provider local`. You can customize endpoint/model/API key with `/provider endpoint ...`, `/provider model ...`, and `/provider key ...`.
- `/local` manages Ollama only. For a different local provider, switch the local profile back to Ollama before using these commands.
- Ollama's registry key and default model files stay under the sandbox-protected `~/.config/agentos/ollama/home`. If `OLLAMA_MODELS` is set, it must name an existing directory under `~/.config/agentos/ollama`; external custom stores are unsupported.
- Before upgrading with `/local install`, run `/local stop` for every managed endpoint using the installed Ollama runtime. Installation refuses to replace a runtime still in use; it does not automatically stop servers.
- For security, plain `http://` endpoints are restricted to loopback hosts (`127.0.0.1`, `localhost`, `[::1]`); remote endpoints (including a non-loopback Windows host IP under WSL NAT) must use `https://` (or WSL mirrored networking / a local loopback tunnel). Persistent `/memory` entries are isolated per provider boundary.

## Updating

- **TUI hot-update (seconds):** Run `/update apply` inside AgentOS, then restart. If anything goes wrong, run `/update rollback`. If a broken overlay prevents AgentOS from starting, remove the active symlink from a clean recovery shell (use `AgentOS` instead of `AgentOS-Core` for the Full edition) to fall back to the bundled runtime:
  ```powershell
  wsl -d AgentOS-Core --exec /bin/rm -f /home/agent/.local/share/agentos/current
  ```
- **Full OS / base image upgrade:** Back up `~/workspace`, `~/.config/agentos`, `~/.copilot`, and `~/.config/gh` before reinstalling a newer `.wsl` package.

## Troubleshooting

Replace `AgentOS-Core` with `AgentOS` in the commands below if you installed the Full edition.

- **Environment health check (PowerShell):**
  ```powershell
  wsl -d AgentOS-Core --cd /home/agent --exec /usr/local/bin/agentos doctor
  ```
- **Clean recovery shell (PowerShell):**
  ```powershell
  wsl -d AgentOS-Core --exec /bin/bash --noprofile --norc -i
  ```
- Never run `wsl --unregister` to repair a distro unless you have backed up `~/workspace`—unregistering deletes the entire filesystem.

## Contributing & development

See [docs/development.md](docs/development.md) for architecture notes, local Docker/WSL builds, testing, and cloud release workflows, and [agents.md](agents.md) for AI coding agent conventions.
