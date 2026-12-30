#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="github.com/chenxizhang/agentos"
GH_USER="chenxizhang"

usage() {
  cat <<'EOF'
Usage: scripts/pr.sh [--title <title>] [--body-file <path>]

Validate the current feature branch locally, push it, open (or reuse) a non-draft
PR against main, enable squash auto-merge pinned to HEAD, and return to main.
EOF
}

TITLE=""
BODY_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --title) TITLE="${2:?--title requires a value}"; shift 2 ;;
    --body-file) BODY_FILE="${2:?--body-file requires a value}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

BRANCH="$(git branch --show-current)"
if [[ -z "$BRANCH" || "$BRANCH" == "main" ]]; then
  echo "Refusing to open a PR from detached HEAD or main. Switch to a feature branch first." >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree has uncommitted changes. Commit or stash before running scripts/pr.sh." >&2
  exit 1
fi

LOCAL_EMAIL="$(git config --local --get user.email || true)"
if [[ -z "$LOCAL_EMAIL" ]]; then
  echo "Repository-local git user.email is not set. Run: git config --local user.email <personal-github-email>" >&2
  exit 1
fi

if ! command -v gh-as >/dev/null 2>&1; then
  echo "gh-as not found in PATH; install ~/.local/bin/gh-as per agents.md." >&2
  exit 1
fi

REMOTE_RE='^(https://github\.com/|git@github\.com:)chenxizhang/agentos(\.git)?$'
ORIGIN_FETCH="$(git remote get-url origin)"
ORIGIN_PUSH="$(git remote get-url --push origin)"
if [[ ! "$ORIGIN_FETCH" =~ $REMOTE_RE || ! "$ORIGIN_PUSH" =~ $REMOTE_RE ]]; then
  echo "Refusing to proceed: origin remote ($ORIGIN_FETCH / $ORIGIN_PUSH) does not target chenxizhang/agentos." >&2
  exit 1
fi

git fetch --quiet origin main
AHEAD="$(git rev-list --count origin/main..HEAD)"
if [[ "$AHEAD" -eq 0 ]]; then
  echo "Current branch '$BRANCH' has no commits ahead of origin/main." >&2
  exit 1
fi

CHANGED_LINES="$(git diff --numstat origin/main...HEAD | awk '{ add += ($1 == "-" ? 0 : $1); del += ($2 == "-" ? 0 : $2) } END { print add + del }')"
echo "Diff size vs origin/main: ${CHANGED_LINES} line(s) across $(git diff --name-only origin/main...HEAD | wc -l) file(s)."
if [[ "$CHANGED_LINES" -gt 300 ]]; then
  echo "Warning: diff exceeds the 300-line small-PR target in agents.md. Consider splitting if feasible." >&2
fi

for f in tui/*.js; do node --check "$f"; done
for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh scripts/pr.sh; do bash -n "$s"; done
node --test tests/*.test.js

SHA="$(git rev-parse HEAD)"
git push -u origin "$BRANCH"

EXISTING_NUM="$(gh-as "$GH_USER" pr list --repo "$REPO_SLUG" --base main --head "$BRANCH" --state open \
  --json number,isCrossRepository,headRefOid,headRepositoryOwner \
  | node -e '
    const sha = process.argv[1];
    const prs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const match = prs.find((p) => !p.isCrossRepository && p.headRepositoryOwner?.login === "chenxizhang" && p.headRefOid === sha);
    if (match) console.log(match.number);
  ' "$SHA")"
if [[ -n "$EXISTING_NUM" ]]; then
  PR_NUM="$EXISTING_NUM"
  PR_URL="$(gh-as "$GH_USER" pr view "$PR_NUM" --repo "$REPO_SLUG" --json url --jq .url)"
else
  CREATE_ARGS=(pr create --repo "$REPO_SLUG" --base main --head "$BRANCH")
  if [[ -n "$TITLE" && -n "$BODY_FILE" ]]; then
    CREATE_ARGS+=(--title "$TITLE" --body-file "$BODY_FILE")
  elif [[ -n "$TITLE" ]]; then
    CREATE_ARGS+=(--title "$TITLE" --body-file .github/pull_request_template.md)
  elif [[ -n "$BODY_FILE" ]]; then
    CREATE_ARGS+=(--title "$(git log -1 --pretty=%s)" --body-file "$BODY_FILE")
  else
    CREATE_ARGS+=(--fill)
  fi
  PR_URL="$(gh-as "$GH_USER" "${CREATE_ARGS[@]}")"
  PR_NUM="${PR_URL##*/}"
fi

gh-as "$GH_USER" pr merge "$PR_NUM" --repo "$REPO_SLUG" --squash --auto --match-head-commit "$SHA"
git checkout main
echo "PR ready with cloud auto-merge: $PR_URL (head $SHA)"
