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
    bwrap --version
    bwrap --ro-bind / / --tmpfs /mnt --dev /dev --proc /proc --unshare-pid -- bash -ec '\''test -z "$(ls -A /mnt)"'\''
    node --input-type=module -e "
      import assert from '\''node:assert/strict'\'';
      import { mkdir, readFile, rm, stat, writeFile } from '\''node:fs/promises'\'';
      import { sessionOptions } from '\''/usr/lib/agentos/tui/agent.js'\'';
      import { CheckpointStore } from '\''/usr/lib/agentos/tui/checkpoint.js'\'';
      import { addMemory, clearMemory, memoryPrompt } from '\''/usr/lib/agentos/tui/memory.js'\'';
      import { normalizeWindowsPaths } from '\''/usr/lib/agentos/tui/paths.js'\'';
      import { listUserTimers } from '\''/usr/lib/agentos/tui/tasks.js'\'';

      // Verify FreeHand harness, Balanced permissions, and mandatory sandbox bypass denial
      let prompted = 0;
      const ui = { confirm: async () => { prompted++; return false; }, text() {} };
      const opts = sessionOptions(ui, '\''auto'\'', { permission: '\''balanced'\'', harness: '\''freehand'\'', effort: '\''high'\'', workspace: process.cwd() });
      assert.equal(opts.systemMessage.mode, '\''replace'\'');
      assert.equal(opts.inference.reasoningEffort, '\''high'\'');
      assert.deepEqual(await opts.permissions.onRequest({ kind: '\''shell'\'', fullCommandText: '\''uname -s'\'' }), { kind: '\''approve-once'\'' });
      assert.deepEqual(await opts.permissions.onRequest({ kind: '\''shell'\'', fullCommandText: '\''rm -rf ./tmp'\'' }), { kind: '\''reject'\'' });
      assert.deepEqual(await opts.permissions.onRequest({ kind: '\''shell'\'', fullCommandText: '\''uname -s'\'', requestSandboxBypass: true }), { kind: '\''reject'\'' });
      assert.equal(prompted, 1);
      const yolo = sessionOptions(ui, '\''auto'\'', { permission: '\''yolo'\'' });
      assert.deepEqual(await yolo.permissions.onRequest({ kind: '\''shell'\'', fullCommandText: '\''uname -s'\'', requestSandboxBypass: true }), { kind: '\''reject'\'' });

      // Verify workspace CheckpointStore snapshot + restore
      await writeFile('\''cp-test.txt'\'', '\''v1\n'\'');
      const cp = new CheckpointStore(process.cwd());
      const snap = await cp.snapshot('\''WSL check'\'');
      await writeFile('\''cp-test.txt'\'', '\''v2\n'\'');
      await writeFile('\''cp-extra.txt'\'', '\''extra\n'\'');
      await cp.restore(snap.id);
      assert.equal(await readFile('\''cp-test.txt'\'', '\''utf8'\''), '\''v1\n'\'');
      await assert.rejects(readFile('\''cp-extra.txt'\'', '\''utf8'\''));
      await rm('\''cp-test.txt'\'', { force: true });

      // Verify persistent memory permissions and prompt injection
      await addMemory('\''WSL memory test'\'');
      const memFile = process.env.HOME + '\''/.config/agentos/memory.md'\'';
      assert.equal((await stat(memFile)).mode & 0o777, 0o600);
      assert.match(await memoryPrompt(), /WSL memory test/);
      await clearMemory();

      // Verify Windows path normalization
      assert.equal(normalizeWindowsPaths('\''C:\\\\Users\\\\demo\\\\a.txt'\'', process.cwd()).text, '\''/mnt/c/Users/demo/a.txt'\'');

      // Verify live systemd --user timer discovery
      assert.ok(Array.isArray(await listUserTimers()));
    "
    mkdir -p ~/.local/share/agentos/current
    printf '\''console.log("overlay-ok");\n'\'' > ~/.local/share/agentos/current/main.js
    python3 -c '\''import os, pty, subprocess
m, s = pty.openpty()
p = subprocess.Popen(["agentos"], stdin=s, stdout=s, stderr=s, close_fds=True)
os.close(s)
out = b""
while True:
    try:
        chunk = os.read(m, 4096)
        if not chunk: break
        out += chunk
    except OSError:
        break
os.close(m)
assert p.wait() == 0 and b"overlay-ok" in out, out
'\''
    rm -rf ~/.local/share/agentos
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
