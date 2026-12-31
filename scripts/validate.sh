#!/usr/bin/env bash
set -euo pipefail

for f in tui/*.js scripts/*.mjs; do
  node --check "$f"
done

for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh scripts/pr.sh scripts/validate.sh; do
  bash -n "$s"
done

node --test tests/*.test.js
