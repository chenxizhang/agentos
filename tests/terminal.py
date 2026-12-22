"""Exercise a first-run terminal without using any personal credentials."""
import os
import pty
import select
import signal
import time


pid, fd = pty.fork()
if not pid:
    os.execv("/bin/bash", ["bash", "-il"])

pending = b""
transcript = b""


def expect(text):
    global pending, transcript
    deadline = time.monotonic() + 20
    while text.encode() not in pending:
        if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
            raise AssertionError((text, transcript[-1200:]))
        chunk = os.read(fd, 8192)
        assert chunk, transcript[-1200:]
        pending += chunk
        transcript += chunk
    pending = pending.split(text.encode(), 1)[1]


def send(line):
    os.write(fd, (line + "\r").encode())


try:
    expect("What would you like to do?")
    expect("❯")
    os.write(fd, b"/")
    expect("Commands & skills")
    expect("/model")
    os.write(fd, b"skills\r")
    expect("Skills  ")
    expect("/agentos-support")
    os.write(fd, b"\x03")
    expect("Ask anything")
    send("现在默认的模型用的那个")
    expect("Default model: auto")
    expect("Ask anything")
    send("pwd")
    expect("/home/agent/workspace")
    expect("Ask anything")
    send("我在哪个目录？")
    expect("/home/agent/workspace")
    expect("Ask anything")
    send("hi")
    expect("Preparing session")
    expect("Sign in to GitHub")
    expect("›")
    send("no")
    expect("Sign-in cancelled")
    expect("Ask anything")
    send("whoami")
    expect("Local")
    expect("agent")
    expect("Ready")
    os.write(fd, "草稿".encode() + b"\x1b[<64;10;10M")
    expect("草稿")
    expect("End to follow")
    os.write(fd, b"\x15\x1b[19~")
    expect("Canvas")
    expect("Live")
    os.write(fd, b"\x1b[19~")
    assert b"Choose a number" not in transcript
    assert b"Copilot CLI" not in transcript
    send("退出")
    expect("\x1b[?1006l")
    expect("\x1b[?1049l")
    signal.alarm(10)
    _, result = os.waitpid(pid, 0)
    assert result == 0, result
    print("AgentOS terminal passed")
finally:
    os.close(fd)
