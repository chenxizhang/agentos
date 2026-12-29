#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=${1:-dist/agentos-tui.tar.gz}
mkdir -p "$(dirname "$output")"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp tui/package.json tui/package-lock.json tui/*.js "$stage/"
test -f tui/node_modules/@microsoft/copilot-sdk/package.json || {
    echo "Install TUI dependencies with npm ci before packing" >&2
    exit 1
}
cp -a tui/node_modules "$stage/"
tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$output.part" -C "$stage" .
mv "$output.part" "$output"
echo "Packed $output ($(du -h "$output" | awk '{print $1}'))"
