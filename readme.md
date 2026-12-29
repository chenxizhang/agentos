# AgentOS for WSL

An agent-first **Ubuntu 26.04.1 LTS** workspace for Windows 11 (WSL 2 x64), powered by the GitHub Copilot SDK. Open it and describe what you want—with built-in `bubblewrap` sandboxing, automatic `/undo` checkpoints, live Canvas preview, and one-command self-updates.

> **Preview notice:** AgentOS is a personal preview, not an official Ubuntu, Microsoft, or GitHub product.

## Choose an edition

| Edition | Windows name | Size | Best for | Installer |
| --- | --- | --- | --- | --- |
| **Core** | `AgentOS-Core` | ~326 MB | Fast, lightweight agent workflows & dev (`uv`, `fd`, no Snap/GPU stack) | `agentos-core-amd64.wsl` |
| **Full** | `AgentOS` | ~705 MB | Full Canonical Ubuntu 26.04.1 LTS WSL environment | `agentos-amd64.wsl` |

Both editions include the same AgentOS terminal UI, Copilot CLI, GitHub CLI (`gh`), `bubblewrap` sandbox, Node.js, Git, Python `venv`, `systemd` user timers, and `agent-browser`.

## Quick start (3 steps)

**Requirements:** Windows 11 with WSL 2 (2.4.4+) and Windows Edge.
Optional for cloud mode only: a GitHub account with Copilot access.

1. **Download & verify:** Get `agentos-core-amd64.wsl` (or `agentos-amd64.wsl`) and `checksums.txt` from [Releases](https://github.com/chenxizhang/agentos/releases). Verify the SHA-256 in PowerShell, compare it against the matching filename in `checksums.txt`, and do not install if the hashes differ:
   ```powershell
   Get-FileHash .\agentos-core-amd64.wsl
   ```
2. **Install:** Double-click the `.wsl` file, or run:
   ```powershell
   wsl --install --from-file .\agentos-core-amd64.wsl
   ```
3. **Launch & chat:** Open **AgentOS-Core** (or **AgentOS**) from Windows Terminal or Start, then type any request in any language—for example:
   > *Create a sample expense CSV, summarize it by category, verify the totals, and preview the report.*

By default, AgentOS now starts in **local model mode** (`ollama` + `qwen3:1.7b`) and does not require Copilot sign-in.
If you prefer cloud Copilot models, run `/provider cloud` and then sign in.

Your files persist in `\\wsl.localhost\AgentOS-Core\home\agent\workspace` (or `AgentOS` for Full).

## Everyday commands

Press `/` or `F1` / `Ctrl+P` to open the command palette at any time.

| Command / Shortcut | What it does |
| --- | --- |
| `/provider` | Switch model provider mode: `local` (default), `cloud`, or `custom` OpenAI-compatible endpoint |
| `/model` | Switch model id (cloud catalog in `cloud` mode, endpoint model id in `local/custom`) |
| `/effort` | Set reasoning effort (`auto`, `low`, `medium`, `high`, `xhigh`) |
| `/harness` | Switch between `freehand` (default minimal harness) and `standard` |
| `/permission` | Switch sandbox permission mode: `safe`, `balanced` (default), or `yolo` |
| `/undo` | Preview and restore workspace files from automatic pre-turn checkpoints |
| `/memory` | View, add, search, or forget persistent preferences (`~/.config/agentos/memory.md`) |
| `/tasks` | View and manage SDK background tasks and `systemd --user` timers |
| `/diff`, `/diff canvas` | View colorized unstaged `git diff` inline or in Canvas |
| `/update` | Check latest release, `/update apply` verified TUI overlay, or `/update rollback` |
| `@file` | Fuzzy-autocomplete workspace files directly in the prompt |
| `/canvas`, `F8` | Toggle live split-pane preview (Markdown, code, images, HTML) |
| `/interact`, `F4` | Run interactive local HTML preview in Canvas (`F5` reload, `F10` fullscreen) |
| `/resume`, `/copy` | Restore a previous session / copy the last answer as Markdown |
| `Ctrl+C` / `Ctrl+D` | Cancel active turn or clear input / exit on empty prompt |

**Tips:**
- Pasting Windows paths (`\\wsl.localhost\...` or `C:\...`) automatically converts them to Linux/workspace paths.
- Windows drives (`/mnt/c`, `/mnt/d`, `/mnt/e`) are denied inside the `bubblewrap` sandbox by default; copy files into `~/workspace` to work on them safely.
- Say **install browser** once to download headless Chrome for `agent-browser` and HTML Canvas previews.
- Local mode default endpoint: `http://127.0.0.1:11434/v1` (Ollama-compatible). You can change endpoint/model/API key with `/provider endpoint ...`, `/provider model ...`, and `/provider key ...`.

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
