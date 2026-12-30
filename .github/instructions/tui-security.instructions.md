---
applyTo: "tui/**"
---

# TUI Security and Runtime Invariants

When editing `tui/*.js`, satisfy these invariants on the first pass:

- **Sandbox isolation:** Never pass global `--yolo` in `tui/agent.js`, never remove `--sandbox`, and always reject `requestSandboxBypass` across `safe`, `balanced`, and `yolo` modes.
- **Protected state & secrets:** Store provider API keys, local runtime binaries, PID records, and logs under sandbox-denied `~/.config/agentos`. Never include `~/.config/agentos` secrets in checkpoints or workspace paths.
- **Credential redaction & boundaries:** Redact API keys and URL userinfo/query credentials before rendering drafts, transcripts, or saving input history. Clear saved API keys atomically whenever an endpoint's normalized origin or path changes.
- **Endpoint & subprocess hardening:** Require HTTPS for non-loopback endpoints, avoid following redirects across trust boundaries (`redirect: "error"`), scrub dangerous inherited environment variables (such as `TAR_OPTIONS`) before spawning external tools, attach child `error`/`close` handlers synchronously before any `await`, and verify `/proc/<pid>` identity before signaling detached processes.
- **Session safety:** Never resume an unpersisted empty session; require explicit user confirmation before transferring conversation history across provider boundaries; guard stale async results against newer session or sandbox events.
- **Zero-build ESM:** Keep `tui/*.js` valid zero-build Node.js ESM targeting the pinned SDK minimum (`>=22.12.0` on the Node 22 line). Avoid adding npm dependencies unless strictly necessary, audited for vulnerabilities, and installed with `--ignore-scripts --omit=optional`.
