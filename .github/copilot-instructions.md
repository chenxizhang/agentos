Follow `agents.md` at the repository root and scoped rules in `.github/instructions/` for architecture, invariants, and validation commands.

Key rules for all edits and reviews:
- Keep PRs small, single-purpose (target <= 300 lines), and validated locally before pushing.
- Preserve `bubblewrap` (`--sandbox`) isolation: never reintroduce global `--yolo` in `tui/agent.js` or approve `requestSandboxBypass`.
- Keep `tui/*.js` zero-build Node.js ESM and verify with `node --test tests/*.test.js`.
- Keep `readme.md` concise and user-focused; place build/maintainer documentation in `docs/development.md`.
- Write all code, comments, and documentation in English using lowercase English file/directory names.
- Never commit generated `.wsl` images, `dist/`, or `.cache/` artifacts.
