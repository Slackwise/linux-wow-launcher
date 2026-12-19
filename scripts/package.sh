#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=$(realpath -m "${1:-dist}")
mkdir -p "$output"
temporary=$(mktemp -d -t linux-wow-launcher-package-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
mkdir "$temporary/linux-wow-launcher"
cp -r src bin data scripts install.sh README.md LICENSE "$temporary/linux-wow-launcher/"
if [[ -n "${LWL_RELEASE_VERSION:-}" ]]; then
    if [[ ! $LWL_RELEASE_VERSION =~ ^v[0-9A-Za-z][0-9A-Za-z._+-]*$ ]]; then
        echo "Invalid release version: $LWL_RELEASE_VERSION" >&2
        exit 1
    fi
    printf '%s\n' "$LWL_RELEASE_VERSION" > "$temporary/linux-wow-launcher/VERSION"
fi
chmod +x "$temporary/linux-wow-launcher/bin/linux-wow-launcher" \
    "$temporary/linux-wow-launcher/install.sh" "$temporary/linux-wow-launcher/scripts/package.sh"
tar -czf "$output/linux-wow-launcher.tar.gz" -C "$temporary" linux-wow-launcher
(cd "$output"; sha256sum linux-wow-launcher.tar.gz > SHA256SUMS)
cp install.sh "$output/install.sh"
