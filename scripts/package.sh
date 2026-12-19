#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=$(realpath -m "${1:-dist}")
mkdir -p "$output"
temporary=$(mktemp -d -t linux-wow-launcher-package-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
mkdir "$temporary/linux-wow-launcher"
cp -r src bin data scripts install.sh README.md LICENSE "$temporary/linux-wow-launcher/"
version=$(<VERSION)
if [[ ! $version =~ ^v[1-9][0-9]*$ ]]; then
    echo "Invalid version in VERSION: $version" >&2
    exit 1
fi
if [[ -n "${LWL_RELEASE_VERSION:-}" && $LWL_RELEASE_VERSION != "$version" ]]; then
    echo "Release tag $LWL_RELEASE_VERSION does not match VERSION $version" >&2
    exit 1
fi
cp VERSION "$temporary/linux-wow-launcher/VERSION"
chmod +x "$temporary/linux-wow-launcher/bin/linux-wow-launcher" \
    "$temporary/linux-wow-launcher/install.sh" "$temporary/linux-wow-launcher/scripts/package.sh"
tar -czf "$output/linux-wow-launcher.tar.gz" -C "$temporary" linux-wow-launcher
(cd "$output"; sha256sum linux-wow-launcher.tar.gz > SHA256SUMS)
cp install.sh "$output/install.sh"
