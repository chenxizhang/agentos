#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="github.com/chenxizhang/agentos"
GH_USER="chenxizhang"

usage() {
  cat <<'EOF'
Usage: scripts/pr.sh --confirm-review [--title <title>] [--body-file <path>] [--confirm-wsl]

Validate the current feature branch locally, push it, open (or reuse) a non-draft
PR against main, enable squash auto-merge pinned to HEAD, and return to main.
Use --confirm-review only after completing an adversarial review of the current HEAD.
Use --confirm-wsl only when both core and full image builds and core/full WSL checks have already been completed elsewhere.
EOF
}

validate_changed_paths() {
  local changed_files="$1"
  local validate_packaging=0
  local validate_images=0

  if grep -qE '^(scripts/|tui/|build/|rootfs/|tests/.*\.sh$)' <<<"$changed_files"; then
    validate_packaging=1
  fi
  if grep -qE '^(build/|rootfs/)' <<<"$changed_files"; then
    validate_images=1
  fi

  if grep -qE '^tui/(package\.json|package-lock\.json)$' <<<"$changed_files"; then
    npm ci --prefix tui --ignore-scripts --omit=optional --no-fund
  fi

  if grep -q '^tui/' <<<"$changed_files"; then
    for f in tui/*.js; do node --check "$f"; done
  fi

  for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh scripts/pr.sh; do
    bash -n "$s"
  done
  node --test tests/*.test.js

  if [[ "$validate_packaging" -eq 1 ]]; then
    bash build/pack-tui.sh dist/agentos-tui.tar.gz
  fi
  if [[ "$validate_images" -eq 1 ]]; then
    if [[ "${CONFIRM_WSL:-0}" == "1" ]]; then
      echo "Confirmed: core and full image builds and core/full WSL checks were completed elsewhere."
    else
      bash build/build.sh core
      bash tests/wsl.sh core --browser
      bash build/build.sh full
      bash tests/wsl.sh --browser
    fi
  fi
}

resolve_body_file() {
  local invocation_dir="$1"
  local body_file="$2"
  if [[ -z "$body_file" ]]; then
    return 0
  fi
  if [[ "$body_file" == "-" ]]; then
    printf '%s\n' "$body_file"
    return 0
  fi
  if [[ "$body_file" != /* ]]; then
    body_file="$invocation_dir/$body_file"
  fi
  if [[ ! -f "$body_file" || ! -r "$body_file" ]]; then
    echo "Body file does not exist or is not readable: $body_file" >&2
    return 1
  fi
  printf '%s\n' "$body_file"
}

promote_reused_draft() {
  local pr_num="$1"
  local is_draft="$2"
  if [[ "$is_draft" == "true" ]]; then
    gh-as "$GH_USER" pr ready "$pr_num" --repo "$REPO_SLUG"
  fi
}

wait_for_pr_head() {
  local pr_num="$1"
  local expected_sha="$2"
  local attempts="${PR_HEAD_POLL_ATTEMPTS:-12}"
  local interval="${PR_HEAD_POLL_INTERVAL_SECONDS:-5}"

  if [[ ! "$attempts" =~ ^[0-9]+$ ]] || (( attempts < 1 || attempts > 12)); then
    attempts=12
  fi
  if [[ ! "$interval" =~ ^[0-9]+$ ]] || (( interval < 0 || interval > 5)); then
    interval=5
  fi

  local actual_sha=""
  local attempt
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    actual_sha="$(gh-as "$GH_USER" pr view "$pr_num" --repo "$REPO_SLUG" --json headRefOid --jq .headRefOid 2>/dev/null || true)"
    if [[ "$actual_sha" == "$expected_sha" ]]; then
      return 0
    fi
    if (( attempt < attempts && interval > 0)); then
      sleep "$interval"
    fi
  done

  echo "Timed out waiting for PR #$pr_num head to propagate to $expected_sha (last observed $actual_sha)." >&2
  return 1
}

main() {
TITLE=""
BODY_FILE=""
CONFIRM_WSL=0
CONFIRM_REVIEW=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --title) TITLE="${2:?--title requires a value}"; shift 2 ;;
    --body-file) BODY_FILE="${2:?--body-file requires a value}"; shift 2 ;;
    --confirm-wsl) CONFIRM_WSL="1"; shift ;;
    --confirm-review) CONFIRM_REVIEW="1"; shift ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ "$CONFIRM_REVIEW" != "1" ]]; then
  echo "Complete an adversarial review of the current HEAD, then pass --confirm-review before pushing." >&2
  exit 1
fi

ROOT="$(git rev-parse --show-toplevel)"
INVOCATION_DIR="$(pwd -P)"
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

if [[ -n "$BODY_FILE" ]]; then
  RESOLVED_BODY_FILE="$(resolve_body_file "$INVOCATION_DIR" "$BODY_FILE")" || exit 1
  BODY_FILE="$RESOLVED_BODY_FILE"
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

CHANGED_FILES="$(git diff --no-renames --name-only origin/main...HEAD)"
validate_changed_paths "$CHANGED_FILES"

SHA="$(git rev-parse HEAD)"
git push -u origin "$BRANCH"

EXISTING_NUM="$(gh-as "$GH_USER" pr list --repo "$REPO_SLUG" --base main --head "$BRANCH" --state open \
  --json number,isCrossRepository,isDraft,headRefOid,headRepositoryOwner \
  | node -e '
    const sha = process.argv[1];
    const prs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const candidates = prs.filter((p) =>
      !p.isCrossRepository &&
      p.headRepositoryOwner?.login === "chenxizhang"
    );
    const match = candidates.find((p) => p.headRefOid === sha) || candidates[0];
    if (match) console.log(`${match.number}\t${match.isDraft ? "true" : "false"}`);
  ' "$SHA")"
if [[ -n "$EXISTING_NUM" ]]; then
  PR_NUM="${EXISTING_NUM%%$'\t'*}"
  EXISTING_DRAFT="${EXISTING_NUM#*$'\t'}"
  promote_reused_draft "$PR_NUM" "$EXISTING_DRAFT"
  PR_URL="$(gh-as "$GH_USER" pr view "$PR_NUM" --repo "$REPO_SLUG" --json url --jq .url)"
else
  CREATE_ARGS=(pr create --repo "$REPO_SLUG" --base main --head "$BRANCH")
  if [[ -n "$TITLE" && -n "$BODY_FILE" ]]; then
    CREATE_ARGS+=(--title "$TITLE" --body-file "$BODY_FILE")
  elif [[ -n "$TITLE" ]]; then
    CREATE_ARGS+=(--title "$TITLE" --body-file "$ROOT/.github/pull_request_template.md")
  elif [[ -n "$BODY_FILE" ]]; then
    CREATE_ARGS+=(--title "$(git log -1 --pretty=%s)" --body-file "$BODY_FILE")
  else
    CREATE_ARGS+=(--fill)
  fi
  PR_URL="$(gh-as "$GH_USER" "${CREATE_ARGS[@]}")"
  PR_NUM="${PR_URL##*/}"
fi

wait_for_pr_head "$PR_NUM" "$SHA"
gh-as "$GH_USER" pr merge "$PR_NUM" --repo "$REPO_SLUG" --squash --auto --match-head-commit "$SHA"
git checkout main
echo "PR ready with cloud auto-merge: $PR_URL (head $SHA)"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
