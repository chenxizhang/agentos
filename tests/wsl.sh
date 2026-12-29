#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
terminal_test="$PWD/tests/terminal.py"
image=agentos-amd64.wsl
if [[ ${1:-} == core ]]; then
    shift
    cd dist/core
    image=agentos-core-amd64.wsl
else
    cd dist
fi
sha256sum -c checksums.txt
wsl=/mnt/c/Windows/System32/wsl.exe
name="AgentOS-Test-$(cat /proc/sys/kernel/random/uuid)"
image=$(wslpath -w "$PWD/$image")
"$wsl" --install --from-file "$image" --name "$name" --no-launch | iconv -f UTF-16LE
trap '"$wsl" --unregister "$name" | iconv -f UTF-16LE' EXIT
run() {
    "$wsl" -d "$name" --cd /home/agent --exec "$@"
}
# WSL interop pipes do not carry the calling terminal into the guest.
"$wsl" -d "$name" --cd / </dev/null
run python3 - < "$terminal_test"
run bash -ec '
    . /etc/os-release
    echo "$PRETTY_NAME"
    test "$PRETTY_NAME" = "Ubuntu 26.04.1 LTS"
    test "$(id -u)" = 1000
    test "$USER" = agent
    test "$(ps -p 1 -o comm=)" = systemd
    if grep -qx "defaultName = AgentOS-Core" /etc/wsl-distribution.conf; then
        # The WSL kernel can expose a shared dxg node even without GPU integration.
        grep -A1 "^\[gpu\]$" /etc/wsl.conf | grep -qx "enabled=false"
        test ! -d /usr/lib/wsl/drivers
        test ! -d /usr/lib/wsl/lib
        test "$(systemctl --failed --no-legend --plain | wc -l)" -eq 0
        uv --version
        fd --version
        systemd-run --user --on-active=1s --timer-property=AccuracySec=100ms --unit=agentos-test /usr/bin/touch "$HOME/workspace/timer-fired"
        timeout 15 bash -c "until test -f ~/workspace/timer-fired; do sleep 0.5; done"
    fi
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
run test -w /dev/net/tun
echo "WSL checks passed"
