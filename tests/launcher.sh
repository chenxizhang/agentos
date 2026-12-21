#!/bin/bash
# Run only inside a disposable container built from the release image.
set -euo pipefail
[[ -e /.dockerenv && ! -e /home/agent ]]
/usr/lib/agentos/oobe
install -d -o agent -g agent /home/agent/.local/bin
cat >/home/agent/.local/bin/copilot <<'MOCK'
#!/bin/bash
set -eu
printf '%s: %s\n' "$PWD" "$*" >> "$HOME/events"
case "$*" in
    'login --web-flow')
        [[ $BROWSER == /usr/lib/agentos/edge ]] || exit 2
        [[ ! -f $HOME/reject ]] ;;
    '--sandbox --no-auto-update'|'--sandbox --no-auto-update --resume')
        [[ $AGENTOS_ACTIVE == 1 && $PWD == "$HOME/workspace" ]] ;;
    *) exit 3 ;;
esac
MOCK
chmod 755 /home/agent/.local/bin/copilot
cd /home/agent
launch() {
    printf '%s' "$1" | runuser -u agent -- script -qec 'bash -il' /dev/null
}
touch reject
launch $'\n0\n' > /tmp/rejected
grep -q 'Login did not complete' /tmp/rejected
test ! -f .config/agentos/onboarded
rm reject
launch $'\n2\n0\n' > /tmp/started
test -f .config/agentos/onboarded
grep -Fx '/home/agent/workspace: --sandbox --no-auto-update --resume' events
echo keep > workspace/note
echo '{}' > .copilot/settings.json
launch $'5\n0\n' > /tmp/reopened
test "$(grep -c 'login --web-flow' events)" == 2
test "$(grep -c 'no-auto-update$' events)" == 2
grep -Fx keep workspace/note
grep -Fx '{}' .copilot/settings.json
runuser -u agent -- bash -lc 'echo ordinary' | grep -Fx ordinary
if /usr/lib/agentos/edge 'file:///tmp/test'; then exit 1; fi
echo "Launcher checks passed"
