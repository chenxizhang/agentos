# AgentOS for WSL

AgentOS is a personal, agent-first Ubuntu 26.04.1 LTS workspace for Windows x64.
Open it and describe the outcome you want. The only interactive login surface
is AgentOS, a terminal UI built with the Microsoft Copilot SDK. It talks to
the bundled Copilot runtime over stdio, without launching its interactive UI.
Bash remains available for recovery, scripts and IDEs.
This is a private preview, not an official Ubuntu, Microsoft or GitHub product.

## Choose an edition

| Edition | Windows name | Base | Installer |
| --- | --- | --- | --- |
| Core | AgentOS-Core | Ubuntu 26.04.1 minimal OCI rootfs | `agentos-core-amd64.wsl` |
| Full | AgentOS | Canonical Ubuntu 26.04.1 WSL rootfs | `agentos-amd64.wsl` |

Core is the CPU-only edition for agent workflows and AI application development.
Both editions run the same terminal, Copilot runtime, GitHub CLI, Linux sandbox,
Node.js, Git and Python. Both use systemd, including user services and timers.
Timers do not wake a stopped WSL distribution or a sleeping Windows machine.
Docker is a build tool only; neither edition needs Docker to run.

Core adds `uv`, `uvx` and `fd`, skips Snap and the desktop graphics stack,
and sets `[gpu] enabled=false` for this distribution only. WSL may still
expose the shared kernel's `/dev/dxg` node; Core does not mount Windows GPU
libraries or install GPU drivers. This is not a hardware isolation boundary.
The `agent-browser` CLI and skill are included. Ask to **install browser**
to download Chrome and extract the required Ubuntu libraries into
`~/.agent-browser/core-libs` without sudo. These private libraries are not
managed by system-wide apt upgrades. They are used only by agent-browser.

Install Core by double-clicking its verified `.wsl` file or running
`wsl --install --from-file .\agentos-core-amd64.wsl`. Open **AgentOS-Core**.
Use `AgentOS-Core` instead of `AgentOS` in the paths and commands below.
The two installations have independent workspaces, permissions and accounts.
Do not unregister the full edition or copy its credential files.

## Start here

Use Windows 11 with current WSL 2 (WSL 2.4.4 or later for `.wsl` packaging),
Windows Edge, internet access and a GitHub account with Copilot CLI access.
Organization policies and usage limits still apply. ARM64 is not included.

1. If AgentOS is already installed, open **AgentOS** from Windows Terminal or
   Start. Otherwise download `agentos-amd64.wsl` and `checksums.txt` from
   [Releases](https://github.com/arechen_microsoft/agentos/releases). Compare
   the SHA-256 using `Get-FileHash .\agentos-amd64.wsl` in PowerShell, then
   double-click the image. Alternatively use
   `wsl --install --from-file .\agentos-amd64.wsl`.
2. Type a request in any language. If needed, confirm sign-in in the terminal
   and authorize GitHub in Edge. The first launch creates a local
   `agent` account automatically. No Windows or Linux password is needed.
   If no credential store is available, Copilot may ask to store credentials
   in plain text in the guest. Decline if that is unacceptable. Never paste
   credentials into the conversation. Review any workspace trust prompt.
3. Try: **Create a sample expense CSV, summarize it by category, check that
   the totals match, and save the report beside the CSV.** Work persists in
   `\\wsl.localhost\AgentOS\home\agent\workspace` in Windows Explorer.
4. AgentOS defaults to `--yolo`: ordinary tool, path and URL requests are
   automatically approved. Use only trusted workspaces. Organization rules,
   sandbox restrictions and sign-in consent still apply.
   Ctrl+C stops work and Ctrl+D closes an empty prompt. Ask to
   **resume last session** or start a **new conversation** without switching UI.

The same input accepts requests like **check my environment**, **open workspace**,
**install browser** and **sign in**. Missing workspace directories and initial
settings are restored on startup. GitHub CLI has separate authorization.
Ask to **connect GitHub** or **list my private repositories** (up to 1,000
owned repositories). The SDK's masking proxy enables GitHub CLI and HTTPS
Git access inside the sandbox without copying the user's credentials into it.
GitHub CLI sign-in in the guest and the account selected by the SDK can differ.

Ask **what is the default model?**, **list models**, or **switch model to
gemini-4-neon**. `/model`, `/models` and `/model auto` work too. AgentOS
validates the choice against the SDK and saves it in `~/.config/agentos/model`.
The terminal starts preparing an authenticated session while you type, without
sending a model prompt. It shows elapsed time, tool outcomes and the serving
model when reported. Tool arguments and internal reasoning are not progress
messages. Ctrl+C cancels an active turn.

Fixed checks such as `pwd`, `ls`, `whoami` and `gh auth status` run locally
without a model. Other commands, pipelines and development requests go through
the agent, not a shell parser. They require connectivity and may be sent to the
model. Do not paste secrets. This is not a persistent interactive Bash PTY;
full-screen programs like vim and interactive SSH are not supported inline.

If startup fails, use PowerShell:
`wsl -d AgentOS --cd /home/agent --exec /usr/local/bin/agentos doctor`.
For a clean shell use `wsl -d AgentOS --exec /bin/bash --noprofile --norc -i`.
Back up work before changing installations. Do not unregister the distribution
to repair it: that deletes its entire filesystem.

## Terminal workspace

Start typing a task, or press `/` to browse the installed CLI command list,
live SDK actions, aliases and skills. Type to filter, use arrows or Page Up/Down,
Tab to complete a name with space for arguments, Enter to run a selection and
Escape to go back. `/help name` shows the full description. F1 or Ctrl+P also
opens the palette without needing to remember a command.

| Input | Result |
| --- | --- |
| `/model` | Search the live model catalog and select a model |
| `/effort` | Set model reasoning effort (`auto`, `low`, `medium`, `high`, `xhigh`) |
| `/harness` | Switch between `freehand` (minimal prompt + `bash`/`ask_user`/`skill`) and `standard` |
| `/permission` | Switch between `safe`, `balanced` (default), and `yolo` inside the bubblewrap sandbox |
| `/undo` | Restore workspace files from an automatic pre-turn checkpoint |
| `/memory` | View, add, search, or forget persistent AgentOS memory (`~/.config/agentos/memory.md`) |
| `/tasks` | View and manage SDK background tasks and `systemd --user` timers |
| `/diff`, `/diff canvas` | Show colorized unstaged git diff inline or in Canvas |
| `/update` | Check latest release, `/update apply` verified TUI overlay, or `/update rollback` |
| `@file` | Fuzzy-autocomplete workspace files inline in the prompt |
| `/skills` | Discover skills; `/agentos-workspace <task>` invokes one |
| `/resume` | Pick a local session from the workspace and restore its timeline |
| `/usage`, `/context`, `/tasks` | View usage, context or background work |
| `/theme` | Select Ocean, Amber or Mono for this terminal |
| Ctrl+R, Up/Down | Search or recall inputs in this window |
| Alt+Enter or Ctrl+J | Insert a line break; bracketed paste stays editable |
| Mouse wheel | Scroll chat, a picker or the preview without changing your draft |
| Page Up/Down, End | Scroll the timeline or return to the latest response |
| F8, `/canvas` | Toggle the live preview, including during generation with F8 |
| F6, `/files` | Search recent workspace files and pin the selection |
| F7 / F9 | Pin the previous or next file |
| F4 / F5 on HTML | Start or stop local JavaScript / reload the interactive page |
| Click in the page / Esc | Focus the browser / return to chat without discarding page state |
| F10 / Esc | Expand Canvas to the whole terminal / return to split view |
| Drag the divider, Alt+Left/Right | Resize the right pane |
| Mouse wheel on an image | Zoom the image or HTML snapshot |
| Fullscreen: + / - / 0 | Zoom in, zoom out or fit the window |
| Fullscreen: arrows / Space | Pan a zoomed picture or pause/resume an animation |
| Ctrl+Page Up/Down | Scroll the preview independently |
| Ctrl+O | Toggle extra tool metadata, not raw arguments or private reasoning |
| `/copy` | Copy the last assistant response as Markdown to Windows |
| Ctrl+C, Ctrl+D | Cancel or clear input; close an empty prompt |

`SDK` means the session runtime handles the command. `AgentOS` means a local
equivalent; not every native subcommand or dialog is implemented. For example,
`/rewind` affects conversation history only, `/diff` shows unstaged changes,
and `/settings` presents supported session controls. `CLI only` marks commands
listed in CLI help that require a different host. These are discoverable but
not executable here. `Agent skill` marks skills the runtime does not expose
for direct invocation. No unsupported slash command is sent as a chat prompt.
The palette is populated asynchronously and may change after sign-in.

### Canvas

Ask to **open canvas**, type **preview report.md**, or use `/preview path`.
The pane follows the newest workspace file until you pin one. Use `/canvas live`
to follow new files again. The pane sits on the right at 76 columns or wider
and stacks above the conversation in narrow windows with at least 15 rows.
Use Shift while selecting text if the terminal reserves mouse input for apps.

Canvas watches only while open. It previews Markdown, numbered source or plain
text (first 64 KiB), PNG, JPEG, GIF, WebP and SVG (12 MiB, 16 MP maximum).
It probes the terminal for Sixel and pixel geometry. A supported terminal
receives a pixel raster up to 2048 by 1440; other terminals get true-color
half blocks. `AGENTOS_SIXEL=0` forces text mode; `AGENTOS_SIXEL=1` forces
graphics only if you know the terminal supports it. Large animations show
their first frame instead of buffering all frames. Zoom ranges from 25% to
800% of fit. No browser or GPU is needed for these five formats.

**Preview report.html** renders a read-only snapshot in a separate headless
Chrome session. Ask to **install browser** once if needed. Pin the document
to follow changes to its styles. Scripts are off in ordinary previews.

For a trusted local page press **F4**, say **interactive preview report.html**,
or use `/interact report.html`. Canvas keeps Chrome running and streams the
viewport into the terminal. Buttons, keyboard input, paste, Tab, Enter and
mouse-wheel scrolling operate the page. Resize the divider or use F10 for
more space. Escape or clicking the chat pane returns input to the agent.
Click the page to resume. Edits do not automatically run new code; F5 starts
a new session from disk. F4, closing Canvas or switching files ends the page.

This is not a general web browser. The page runs in a sandboxed iframe at a
temporary loopback URL. It can load inline scripts, local `.js`/`.mjs`, CSS,
images and fonts under its folder. Remote dependencies, network requests from
scripts, persistent storage, popups and form navigation are not supported.
Use self-contained apps and do not enter credentials. Sixel is recommended
for readable text. File contents and browser keystrokes are not sent to the
model by Canvas. It skips hidden paths, symlinks and common dependency trees.
Discovery is bounded to 80 directories, 1,500 entries and 100 recent files;
use a workspace-relative path for other files. Do not place secrets in
previewable files. Close Canvas before sharing the terminal.

### Runtime choice

Keep the Node SDK and terminal together while skills use both Node and Python.
An all-Rust UI would still need those runtimes in the development images.
Image decoding runs in a time-limited child process; the editor, renderer and
preview model remain separate from Copilot session handling. If sustained
render latency becomes an issue, profile long transcripts, large pastes and
image refreshes first. Compare a Rust renderer using Ratatui and Crossterm
against those same workloads before replacing the SDK or adding IPC.

## Design and limits

- Canonical's WSL rootfs supplies systemd, Git, curl and Python. A local Docker
  build adds Python venv, Node.js (runtime only), jq, ripgrep, GitHub CLI,
  Copilot CLI, agent-browser, browser libraries and Linux sandbox dependencies.
  The optional Chrome download uses the upstream current browser, not a
  browser embedded in the image. No npm lifecycle scripts run. npm is omitted
  because of advisories in its bundled dependencies.
- WSL OOBE only creates UID 1000 and its directories. There is no sudo grant.
  Interactive Bash login hands off to `agentos`; noninteractive commands and
  nested shells keep Bash. The launcher scopes the Edge bridge to login,
  uses Linux executables, and starts a sandboxed SDK session in `allow-all`
  mode with an interactive fallback for required approvals. Fixed local checks, authentication,
  browser installation and opening Explorer are host actions, not model tools.
  Skills cover workspace tasks, support and browser automation.
- New users start with sandbox denials for `/mnt/c`,
  `/mnt/d` and `/mnt/e`. Copy only the input files you want to share.
  These settings are not a security boundary for the whole distribution:
  other drives, standalone processes, the recovery shell, Windows interop,
  user overrides and external WSL clients are not covered by this policy.
  Do not grant blanket trust. Model requests can send context off-device.
  The browser and CLI need separate permissions inside the sandbox.
- This preview has no AgentOS updater, hosted service, cloud deployment,
  Docker daemon, Azure CLI or enterprise plugins. Ubuntu's own package
  policies remain separate. Review and maintain the guest before using it
  with sensitive data. Never redistribute an exported personal installation.

## Build and verify locally

On Linux x86-64 with Docker Engine/BuildKit, Node.js 24+, npm, Bash, GNU tar, gzip, xz, curl and
sha256sum, from the repository root:

```bash
# Core
bash build/build.sh core
docker run --rm --network none -v "$PWD/tests:/tests:ro" agentos-core:local bash /tests/launcher.sh
bash tests/wsl.sh core --browser

# Full
bash build/build.sh
node --test tests/*.test.js
# With agent-browser and Chrome installed locally, also run the HTML pixel check:
AGENTOS_TEST_BROWSER=1 node --test tests/canvas.test.js tests/web.test.js
docker run --rm --network none -v "$PWD/tests:/tests:ro" agentos:local bash /tests/launcher.sh
bash tests/wsl.sh --browser
```

Run `tests/wsl.sh` **from WSL** with Windows interop enabled. It registers
a uniquely named temporary distro, checks first boot and a guest login PTY,
tests optional Chrome startup, terminates that guest, verifies persistent
data after restart, and unregisters only the temporary guest. Omit `--browser`
to skip the browser download. The terminal tests run in a clean account,
decline the inline sign-in request and verify offline actions remain usable.
Real OAuth, an authorized model response, Windows UI and end-to-end sandbox
tool execution require manual acceptance. Never put login state in the image.

`build/artifacts` pins external archives by SHA-256. Full uses Canonical's
signed WSL release checksums. Core skips that image, pins the amd64 Ubuntu
OCI manifest in `build/dockerfile` and adds `build/core-artifacts`. Its
XZ-compressed installer, inventory and checksums live under `dist/core/`.
The Core guest test also runs a user timer and checks GPU integration.
Apt upgrades the base packages using signed Resolute indexes;
package versions can change on a fresh build. Review advisories and package
scripts before refreshing inputs. `dist/` contains the image, package inventory
and checksums. Only these outputs belong in a private release, not in Git.
Publish new releases explicitly as Latest (`gh release create ... --latest`,
without `--prerelease`) and keep `Preview` in the title while in preview so
GitHub displays the latest release in the repository sidebar.
`packages.tsv` lists Debian packages and then the locked external inputs.

AgentOS project files are for private use only. Third-party terms apply
independently. See `/usr/share/doc/agentos` and the Ubuntu package copyright
files in the image. Copilot CLI is embedded unmodified; its license does not
cover AgentOS. Review all redistribution rights before wider distribution.
