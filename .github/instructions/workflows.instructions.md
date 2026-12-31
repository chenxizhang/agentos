---
applyTo: ".github/workflows/**"
---

# GitHub Actions Workflow Guidelines

- **Keep automation lean:** Target single-maintainer repository scale (1–5 concurrent PRs). Prefer GitHub native rulesets, native `required_review_thread_resolution`, and simple event triggers over custom multi-job polling or sharding machinery.
- **Least privilege:** Declare explicit minimal `permissions` on every workflow and job.
- **Trust boundaries:** Privileged `workflow_run` workflows must never check out untrusted PR code. Verify actor IDs, workflow paths, and exact `head_sha` bindings from GitHub APIs before mutating PR state or publishing required checks.
- **Avoid wasteful triggers:** Do not chain redundant `workflow_run` loops or run frequent idle schedules when no work is pending.
- **PAT-free authentication:** Prefer `GITHUB_TOKEN`, `copilot-requests: write`, OIDC, or GitHub Apps over personal access tokens.
- **GitHub Agentic Workflows (`gh-aw`):** Source workflows live in `.github/workflows/*.md` and compile to `.github/workflows/*.lock.yml` via `gh aw compile --strict --validate`. Never hand-edit generated `*.lock.yml` files.
- **Verification:** Keep embedded workflow script logic covered by unit tests in `tests/*.test.js` and validate workflow YAML before pushing. Keep review-fix test additions focused and avoid generating redundant multi-file test suites that inflate PR diff size.
