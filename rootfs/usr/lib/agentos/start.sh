# Take over top-level interactive WSL sessions (including wsl --install --from-file,
# which spawns a non-login interactive bash with SHLVL=1), never an IDE, script, or nested shell.
if [[ $- == *i* && -t 0 && -t 1 && $EUID == 1000 && -z ${AGENTOS_ACTIVE:-} &&
      -z ${SSH_CONNECTION:-} && -z ${VSCODE_IPC_HOOK_CLI:-} &&
      ${TERM_PROGRAM:-} != vscode && -z ${BASH_EXECUTION_STRING:-} ]] &&
   ( shopt -q login_shell || [[ ${SHLVL:-0} == 1 && -n ${WSL_DISTRO_NAME:-} ]] ); then
    exec /usr/local/bin/agentos
fi
