# Only take over an interactive login, never an IDE, script or nested shell.
if [[ $- == *i* && -t 0 && -t 1 && $EUID == 1000 && -z ${AGENTOS_ACTIVE:-} &&
      -z ${SSH_CONNECTION:-} && -z ${VSCODE_IPC_HOOK_CLI:-} &&
      ${TERM_PROGRAM:-} != vscode && -z ${BASH_EXECUTION_STRING:-} ]] &&
   shopt -q login_shell; then
    exec /usr/local/bin/agentos
fi
