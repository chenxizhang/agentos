#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -m) == x86_64 ]] || { echo "Requires Linux x86_64" >&2; exit 1; }
edition=${1:-full}
case $edition in
    full) name=agentos; output=dist; compressor=(gzip -1) ;;
    core) name=agentos-core; output=dist/core; compressor=(xz -T2 -3) ;;
    *) echo 'Usage: bash build/build.sh [full|core]' >&2; exit 2 ;;
esac
mkdir -p .cache "$output"
if [[ $edition == core ]]; then
    awk '$2 !~ /^ubuntu-.*\.wsl$/' build/artifacts > .cache/core-inputs
    cat build/core-artifacts >> .cache/core-inputs
    inputs=.cache/core-inputs
else
    inputs=build/artifacts
fi
while read -r digest artifact url; do
    file=".cache/$artifact"
    if [[ ! -f $file ]]; then
        curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url" -o "$file.part"
        echo "$digest  $file.part" | sha256sum -c -
        mv "$file.part" "$file"
    fi
    echo "$digest  $file" | sha256sum -c -
done < "$inputs"

npm ci --prefix tui --ignore-scripts --omit=optional --no-fund
docker build -f build/dockerfile --build-arg "edition=$edition" -t "$name:local" .
docker run --rm --network none "$name:local" bash /usr/lib/agentos/check
docker run --rm --network none "$name:local" dpkg-query -W > "$output/packages.tsv"
awk '{print $2 "\t" $1 "\t" $3}' "$inputs" >> "$output/packages.tsv"
if [[ $edition == core ]]; then
    awk '$4 == "core" {print "base\t" $2}' build/dockerfile >> "$output/packages.tsv"
fi
node -e 'for (const [name,p] of Object.entries(require("./tui/package-lock.json").packages)) if (name && !p.optional) console.log([name,p.version,p.integrity].join("\t"))' >> "$output/packages.tsv"
cid=$(docker create "$name:local" /bin/true)
trap 'docker rm "$cid" >/dev/null' EXIT
cd "$output"
docker export "$cid" | tar --delete -f - .dockerenv etc/hostname etc/hosts etc/resolv.conf |
    "${compressor[@]}" > "$name-amd64.wsl.part"
mv "$name-amd64.wsl"{.part,}
sha256sum "$name-amd64.wsl" packages.tsv > checksums.txt
sha256sum -c checksums.txt
