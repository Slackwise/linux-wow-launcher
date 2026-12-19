#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
temporary=$(mktemp -d -t linux-wow-launcher-installer-tests-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
real_curl=$(command -v curl)

for manager in apt-get pacman; do
    fixture="$temporary/$manager"
    mkdir -p "$fixture/bin" "$fixture/home"
    for program in id tar xz sha256sum mktemp mkdir realpath install rm; do
        ln -s "$(command -v "$program")" "$fixture/bin/$program"
    done
    cat > "$fixture/gjs" <<'STUB'
#!/bin/bash
exit 0
STUB
    cat > "$fixture/bin/sudo" <<'STUB'
#!/bin/bash
if [[ ${1:-} == -A ]]; then shift; fi
exec "$@"
STUB
    cat > "$fixture/bin/$manager" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$TEST_LOG"
if [[ ${1:-} == install || ${1:-} == -S ]]; then
    ln -sf "$TEST_GJS" "$TEST_BIN/gjs"
    ln -sf "$TEST_CURL" "$TEST_BIN/curl"
fi
STUB
    ln -s "$(command -v ln)" "$fixture/bin/ln"
    chmod +x "$fixture/gjs" "$fixture/bin/sudo" "$fixture/bin/$manager"
    run_installer() {
        PATH="$fixture/bin" HOME="$fixture/home" \
            XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" \
            TEST_LOG="$fixture/packages.log" TEST_BIN="$fixture/bin" \
            TEST_GJS="$fixture/gjs" TEST_CURL="$real_curl" \
            /bin/bash "$source_dir/install.sh" --from-source="$source_dir"
    }
    run_installer >/dev/null
    if [[ $manager == apt-get ]]; then
        grep -Fx 'update' "$fixture/packages.log"
        grep -Fx 'install -y --no-install-recommends gjs curl gir1.2-gtk-4.0' "$fixture/packages.log"
    else
        grep -Fx -- '-S --needed gjs curl gtk4' "$fixture/packages.log"
    fi
    if grep -E 'python|7zip|umu|proton' "$fixture/packages.log"; then
        echo "Base installation requested an optional dependency." >&2
        exit 1
    fi
    [[ -x "$fixture/home/.local/bin/linux-wow-launcher" ]]
    [[ -f "$fixture/data/linux-wow-launcher/app/src/main.js" ]]
    for distro in index ubuntu arch fedora; do
        [[ -f "$fixture/data/linux-wow-launcher/app/src/distros/$distro.js" ]]
    done
    [[ -f "$fixture/data/linux-wow-launcher/app/data/io.github.Slackwise.LinuxWoWLauncher.svg" ]]
    [[ ! -e "$fixture/data/linux-wow-launcher/proton" ]]
    before=$(wc -l < "$fixture/packages.log")
    run_installer >/dev/null
    [[ $(wc -l < "$fixture/packages.log") == "$before" ]]
done
echo "Installer dependency tests passed."
