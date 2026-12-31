---
applyTo: "**"
excludeAgent: "cloud-agent"
---

# Copilot Code Review Guidelines for AgentOS

This is a single-maintainer personal repository (`chenxizhang/agentos`) with typically 1 to 5 concurrent open pull requests.

## Focus and calibration

- Prioritize high-confidence correctness bugs, security vulnerabilities, sandbox escapes, data loss, and regressions against documented invariants in `agents.md`.
- Do not demand enterprise-scale machinery (such as 100+ concurrent PR sharding, multi-tenant rate-limit pools, or speculative locking) unless the PR explicitly introduces that requirement.
- Do not flag speculative edge cases that rely on attacker preconditions outside the documented threat model, and skip trivial style nitpicks.
- Keep feedback scoped to the PR's stated goal; suggest out-of-scope improvements as brief follow-ups rather than blocking threads.

## Established product decisions (do not re-litigate unless broken)

- **Sandbox integrity:** `bubblewrap` (`--sandbox`) is mandatory, global `--yolo` is never passed in `tui/agent.js`, and `requestSandboxBypass` is rejected in all permission modes.
- **Default permission mode:** Fresh installations default to `yolo` (`safe` fallback on corrupted `prefs.json`).
- **TUI overlay transport:** Runtime overlays package lockfile-pinned dependencies with `--omit=optional` for the spawned-stdio Copilot SDK transport and intentionally omit optional native `koffi` binaries.
- **Workflow credentials:** PR and maintenance automation uses PAT-free authentication (`GITHUB_TOKEN` and `copilot-requests: write`). Generated `gh-aw` `.github/workflows/*.lock.yml` files are compiler outputs; focus reviews on the authored `.github/workflows/*.md` source.
