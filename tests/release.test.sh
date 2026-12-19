#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
temporary=$(mktemp -d -t linux-wow-launcher-release-tests-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
mkdir -p "$temporary/bin" "$temporary/work/scripts"
git init --bare -q "$temporary/remote.git"
git init -q -b dev "$temporary/work"
cp "$source_dir/scripts/release.pl" "$temporary/work/scripts/"
printf 'v1\n' > "$temporary/work/VERSION"
cat > "$temporary/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -eu
for url in "$@"; do :; done
if [[ ${FAKE_LATEST:-none} == error ]]; then
    printf '{"message":"rate limit"}\n403'
elif [[ $url == */releases/latest && ${FAKE_LATEST:-none} == none ]]; then
    printf '{"message":"Not Found"}\n404'
elif [[ $url == */releases/latest ]]; then
    printf '{"tag_name":"v%s"}\n200' "$FAKE_LATEST"
else
    printf '{"full_name":"Slackwise/linux-wow-launcher"}\n200'
fi
EOF
chmod +x "$temporary/bin/curl"
export PATH="$temporary/bin:$PATH"
cd "$temporary/work"
git config user.name 'Release Test'
git config user.email 'release-test@example.invalid'
git config "url.file://$temporary/remote.git.insteadOf" https://github.com/Slackwise/linux-wow-launcher.git
git remote add origin https://github.com/Slackwise/linux-wow-launcher.git
git add VERSION scripts/release.pl
git commit -qm 'Initial version'
printf 'y\n' | perl scripts/release.pl
first=$(git rev-parse HEAD)
[[ $(git --git-dir="$temporary/remote.git" rev-parse refs/heads/prod) == "$first" ]]
[[ $(git --git-dir="$temporary/remote.git" rev-parse 'refs/tags/v1^{commit}') == "$first" ]]

export FAKE_LATEST=1
if printf '2\n' | perl scripts/release.pl; then
    echo 'Release must stop after prompting for a version bump' >&2
    exit 1
fi
[[ $(<VERSION) == v2 ]]
[[ -z $(git --git-dir="$temporary/remote.git" tag --list v2) ]]
git add VERSION
git commit -qm 'Bump version'
second=$(git rev-parse HEAD)

git clone -q --branch prod "$temporary/remote.git" "$temporary/other"
git -C "$temporary/other" config user.name 'Release Test'
git -C "$temporary/other" config user.email 'release-test@example.invalid'
printf 'diverged\n' > "$temporary/other/other"
git -C "$temporary/other" add other
git -C "$temporary/other" commit -qm 'Diverged production'
git -C "$temporary/other" push -q origin prod
diverged=$(git --git-dir="$temporary/remote.git" rev-parse refs/heads/prod)
if printf 'n\n' | perl scripts/release.pl; then
    echo 'Divergent prod must require explicit confirmation' >&2
    exit 1
fi
[[ $(git --git-dir="$temporary/remote.git" rev-parse refs/heads/prod) == "$diverged" ]]
printf 'overwrite prod\n' | perl scripts/release.pl
[[ $(git --git-dir="$temporary/remote.git" rev-parse refs/heads/prod) == "$second" ]]
[[ $(git --git-dir="$temporary/remote.git" rev-parse 'refs/tags/v1^{commit}') == "$first" ]]
[[ $(git --git-dir="$temporary/remote.git" rev-parse 'refs/tags/v2^{commit}') == "$second" ]]
[[ $(git branch --show-current) == dev ]]
if printf 'y\n' | perl scripts/release.pl; then
    echo 'An existing release tag must not be overwritten' >&2
    exit 1
fi
export FAKE_LATEST=error
if printf '3\n' | perl scripts/release.pl --bump; then
    echo 'API errors must prevent version changes' >&2
    exit 1
fi
[[ $(<VERSION) == v2 ]]
echo 'Release tests passed.'
