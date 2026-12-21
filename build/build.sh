#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -m) == x86_64 ]] || { echo "Requires Linux x86_64" >&2; exit 1; }
mkdir -p .cache dist
while read -r digest name url; do
    file=".cache/$name"
    if [[ ! -f $file ]]; then
        curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url" -o "$file.part"
        echo "$digest  $file.part" | sha256sum -c -
        mv "$file.part" "$file"
    fi
    echo "$digest  $file" | sha256sum -c -
done < build/artifacts

npm ci --prefix tui --ignore-scripts --omit=optional --no-fund
docker build -f build/dockerfile -t agentos:local .
docker run --rm --network none agentos:local bash /usr/lib/agentos/check
docker run --rm --network none agentos:local dpkg-query -W > dist/packages.tsv
awk '{print $2 "\t" $1 "\t" $3}' build/artifacts >> dist/packages.tsv
node -e 'for (const [name,p] of Object.entries(require("./tui/package-lock.json").packages)) if (name && !p.optional) console.log([name,p.version,p.integrity].join("\t"))' >> dist/packages.tsv
cid=$(docker create agentos:local /bin/true)
trap 'docker rm "$cid" >/dev/null' EXIT
docker export "$cid" | tar --delete -f - .dockerenv etc/hostname etc/hosts etc/resolv.conf |
    gzip -1 > dist/agentos-amd64.wsl.part
mv dist/agentos-amd64.wsl{.part,}
cd dist
sha256sum agentos-amd64.wsl packages.tsv > checksums.txt
sha256sum -c checksums.txt
