# AgentOS for WSL

AgentOS is a personal, agent-first Ubuntu 24.04 LTS workspace for Windows x64.
Open it, sign in, and describe the outcome you want. The normal interface is
GitHub Copilot CLI. Bash remains available for recovery, scripts and IDEs.
This is a private preview, not an official Ubuntu, Microsoft or GitHub product.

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
2. Press Enter and approve Copilot in Edge. The first launch creates a local
   `agent` account automatically. No Windows or Linux password is needed.
   If no credential store is available, Copilot may ask to store credentials
   in plain text in the guest. Decline if that is unacceptable. Never paste
   credentials into the conversation. Review any workspace trust prompt.
3. Try: **Create a sample expense CSV, summarize it by category, check that
   the totals match, and save the report beside the CSV.** Work persists in
   `\\wsl.localhost\AgentOS\home\agent\workspace` in Windows Explorer.
4. Exit Copilot to return to the numbered menu. On subsequent launches the
   interactive login opens Copilot automatically. Choose **2** for a previous
   session. The onboarding marker is not a credential or an auth check.

| Menu | Action |
| --- | --- |
| 1 / Enter | Start a new session in `~/workspace` |
| 2 | Pick a session to resume |
| 3 | Repeat browser sign-in if authorization expired |
| 4 | Check tools, workspace, namespaces, bubblewrap and GitHub connectivity |
| 5 | Recreate missing directories and default settings without replacing edits |
| 6 | Open ordinary Bash; `exit` returns to the menu |
| 7 | Connect GitHub CLI separately for repository operations |
| 8 | Download Chrome for Testing into the guest for agent-browser |
| 9 | Open the workspace in Windows Explorer |
| 0 | Close AgentOS |

The menu works without GitHub or a model. If startup fails, use PowerShell:
`wsl -d AgentOS --cd /home/agent --exec /usr/local/bin/agentos menu`.
For a clean shell use `wsl -d AgentOS --exec /bin/bash --noprofile --norc -i`.
Back up work before changing installations. Do not unregister the distribution
to repair it: that deletes its entire filesystem.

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
  uses Linux executables, and starts Copilot with `--sandbox --no-auto-update`.
  Skills cover workspace tasks, support and browser automation.
- New users start with manual approvals and sandbox denials for `/mnt/c`,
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

On Linux x86-64 with Docker Engine/BuildKit, Bash, GNU tar, gzip, curl and
sha256sum, from the repository root:

```bash
bash build/build.sh
docker run --rm -i --network none agentos:local bash -s < tests/launcher.sh
bash tests/wsl.sh --browser
```

The last command runs **from WSL** with Windows interop enabled. It registers
a uniquely named temporary distro, checks first boot and a guest login PTY,
tests optional Chrome startup, terminates that guest, verifies persistent
data after restart, and unregisters only the temporary guest. Omit `--browser`
to skip the browser download. The container tests use a fake login and CLI
to cover rejection, retry, session resume and repair without personal tokens.
Real OAuth, an authorized model response, Windows UI and end-to-end sandbox
tool execution require manual acceptance. Never put login state in the image.

`build/artifacts` pins external archives by SHA-256. The Ubuntu image digest
comes from Canonical's signed release checksums. Apt uses signed Noble indexes;
package versions can change on a fresh build. Review advisories and package
scripts before refreshing inputs. `dist/` contains the image, package inventory
and checksums. Only these outputs belong in a private release, not in Git.
`packages.tsv` lists Debian packages and then the locked external inputs.

AgentOS project files are for private use only. Third-party terms apply
independently. See `/usr/share/doc/agentos` and the Ubuntu package copyright
files in the image. Copilot CLI is embedded unmodified; its license does not
cover AgentOS. Review all redistribution rights before wider distribution.
