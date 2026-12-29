#!/bin/bash
set -euo pipefail
[[ -e /.dockerenv && ! -e /home/agent ]]
/usr/lib/agentos/oobe
cd /home/agent
echo keep > workspace/note
settings=$(sha256sum .copilot/settings.json)
runuser -u agent -- python3 /tests/terminal.py
grep -Fx keep workspace/note
echo "$settings" | sha256sum -c -
runuser -u agent -- bash -lc 'echo ordinary' | grep -Fx ordinary
# Verify non-login top-level interactive WSL bash (like wsl --install --from-file) launches TUI directly
runuser -u agent -- python3 -c '
import fcntl, json, os, pty, select, signal, struct, termios, time
expected_ver = ("v" + json.load(open("/usr/lib/agentos/tui/package.json"))["version"]).encode()
pid, fd = pty.fork()
if not pid:
    os.environ["WSL_DISTRO_NAME"] = "AgentOS"
    os.environ.pop("SHLVL", None)
    os.execv("/bin/bash", ["/bin/bash", "-i"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 110, 0, 0))
buf = b""
deadline = time.monotonic() + 20
while b"\xe2\x9d\xaf" not in buf and time.monotonic() < deadline:
    if select.select([fd], [], [], 1)[0]:
        buf += os.read(fd, 8192)
assert b"What would you like to do?" in buf and expected_ver in buf and b"~/workspace" in buf, buf[-800:]
os.write(fd, b"\x04")
end = time.monotonic() + 10
status = None
while time.monotonic() < end:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            if not os.read(fd, 8192): break
        except OSError:
            break
    else:
        waited, st = os.waitpid(pid, os.WNOHANG)
        if waited:
            status = st
            break
if status is None:
    signal.alarm(10)
    _, status = os.waitpid(pid, 0)
assert status == 0, status
os.close(fd)
'
# Verify agentos preserves a writable custom Linux working directory
runuser -u agent -- bash -ec '
mkdir -p ~/workspace/subproj
cd ~/workspace/subproj
python3 -c '\''
import fcntl, os, pty, select, signal, struct, termios, time
pid, fd = pty.fork()
if not pid:
    os.execv("/usr/local/bin/agentos", ["agentos"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 110, 0, 0))
buf = b""
deadline = time.monotonic() + 20
while b"\xe2\x9d\xaf" not in buf and time.monotonic() < deadline:
    if select.select([fd], [], [], 1)[0]:
        buf += os.read(fd, 8192)
assert b"~/workspace/subproj" in buf, buf[-800:]
os.write(fd, b"\x04")
end = time.monotonic() + 10
status = None
while time.monotonic() < end:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            if not os.read(fd, 8192): break
        except OSError:
            break
    else:
        waited, st = os.waitpid(pid, os.WNOHANG)
        if waited:
            status = st
            break
if status is None:
    signal.alarm(10)
    _, status = os.waitpid(pid, 0)
assert status == 0, status
os.close(fd)
'\''
rm -rf ~/workspace/subproj
'
if /usr/lib/agentos/edge 'file:///tmp/test'; then exit 1; fi
