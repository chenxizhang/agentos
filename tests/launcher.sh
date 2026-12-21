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
if /usr/lib/agentos/edge 'file:///tmp/test'; then exit 1; fi
