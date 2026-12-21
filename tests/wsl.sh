#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../dist"
sha256sum -c checksums.txt
wsl=/mnt/c/Windows/System32/wsl.exe
name="AgentOS-Test-$(cat /proc/sys/kernel/random/uuid)"
image=$(wslpath -w "$PWD/agentos-amd64.wsl")
"$wsl" --install --from-file "$image" --name "$name" --no-launch | iconv -f UTF-16LE
trap '"$wsl" --unregister "$name" | iconv -f UTF-16LE' EXIT
run() {
    "$wsl" -d "$name" --cd /home/agent --exec "$@"
}
# WSL interop pipes do not carry the calling terminal into the guest.
"$wsl" -d "$name" --cd / </dev/null
run python3 - < ../tests/terminal.py
run bash -ec '
    test "$(id -u)" = 1000
    test "$USER" = agent
    test "$(ps -p 1 -o comm=)" = systemd
    test ! -e ~/.config/agentos/onboarded
    test -w ~/.config
    test ! -e /.dockerenv
    test -x "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" ||
        test -x "/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe"
    cd workspace
    echo persistent > proof
    copilot --version
    copilot skill list | grep agentos-support
    python3 -m venv .venv
    .venv/bin/python -c "import csv"
    node -e "console.log(process.version)"
    agentos doctor
'
if [[ ${1:-} == --browser ]]; then
    run bash -ec '
        export AGENT_BROWSER_SESSION=agentos-check
        agent-browser install
        trap "agent-browser close" EXIT
        agent-browser open about:blank
        agent-browser snapshot -i
        agent-browser get url | grep -Fx about:blank
    '
fi
run sync
"$wsl" --terminate "$name" | iconv -f UTF-16LE
sleep 3
run bash -lc 'grep -Fx persistent ~/workspace/proof'
echo "WSL checks passed"
