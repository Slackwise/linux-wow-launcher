#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
temporary=$(mktemp -d -t linux-wow-launcher-installer-tests-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
real_curl=$(command -v curl)
completion=$(printf "Installation complete.\n  Open 'Linux WoW Launcher' from the application menu to continue.")

for manager in apt-get pacman; do
    fixture="$temporary/$manager"
    mkdir -p "$fixture/bin" "$fixture/home"
    for program in id tar gzip xz sha256sum mktemp mkdir realpath install rm; do
        ln -s "$(command -v "$program")" "$fixture/bin/$program"
    done
    cat > "$fixture/gjs" <<'STUB'
#!/bin/bash
if [[ ${2:-} == *'imports.gi.versions.Adw'* && ! -f $TEST_ADW_PRESENT ]]; then exit 1; fi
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
    if [[ " $* " == *' gir1.2-adw-1 '* || " $* " == *' libadwaita '* ]]; then
        : > "$TEST_ADW_PRESENT"
    fi
fi
STUB
    ln -s "$(command -v ln)" "$fixture/bin/ln"
    chmod +x "$fixture/gjs" "$fixture/bin/sudo" "$fixture/bin/$manager"
    run_installer() {
        PATH="$fixture/bin" HOME="$fixture/home" \
            XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" \
            TEST_LOG="$fixture/packages.log" TEST_BIN="$fixture/bin" \
            TEST_GJS="$fixture/gjs" TEST_CURL="$real_curl" TEST_ADW_PRESENT="$fixture/adw-present" \
            /bin/bash "$source_dir/install.sh" --from-source="$source_dir"
    }
    output=$(run_installer)
    [[ $output == *'[1/4] Checking system dependencies'* ]]
    [[ $output == *'Installing only missing dependencies:'* ]]
    [[ $output == *'[2/4] Preparing application source'* && $output == *'Using local source:'* ]]
    [[ $output == *'[3/4] Installing application files'* && $output == *'[4/4] Creating the application-menu icon'* ]]
    [[ $output == *"$completion" && $output != *$'\033'* ]]
    if [[ $manager == apt-get ]]; then
        grep -Fx 'update' "$fixture/packages.log"
        grep -Fx 'install -y --no-install-recommends gjs curl gir1.2-gtk-4.0 gir1.2-adw-1' "$fixture/packages.log"
    else
        grep -Fx -- '-S --needed gjs curl gtk4 libadwaita' "$fixture/packages.log"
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
    for icon in umu nvidia; do
        cmp "$source_dir/data/$icon.svg" "$fixture/data/linux-wow-launcher/app/data/$icon.svg"
    done
    cmp "$source_dir/data/proton.png" "$fixture/data/linux-wow-launcher/app/data/proton.png"
    cmp "$source_dir/data/ATTRIBUTION.txt" "$fixture/data/linux-wow-launcher/app/data/ATTRIBUTION.txt"
    for icon in battlenet wow-retail wow-forever wow-classic; do
        cmp "$source_dir/data/$icon.png" "$fixture/data/linux-wow-launcher/app/data/$icon.png"
    done
    [[ ! -e "$fixture/data/linux-wow-launcher/proton" ]]
    before=$(wc -l < "$fixture/packages.log")
    output=$(run_installer)
    [[ $output == *'All required dependencies are already available; no packages will be installed.'* ]]
    [[ $(wc -l < "$fixture/packages.log") == "$before" ]]
    rm "$fixture/adw-present"
    output=$(run_installer)
    if [[ $manager == apt-get ]]; then
        [[ $output == *'Installing only missing dependencies: gir1.2-adw-1'* ]]
        grep -Fx 'install -y --no-install-recommends gir1.2-adw-1' "$fixture/packages.log"
    else
        [[ $output == *'Installing only missing dependencies: libadwaita'* ]]
        grep -Fx -- '-S --needed libadwaita' "$fixture/packages.log"
    fi
done

expected_version=$(<"$source_dir/VERSION")
LWL_RELEASE_VERSION="$expected_version" bash "$source_dir/scripts/package.sh" "$fixture/release"
rm "$fixture/bin/curl"
cat > "$fixture/bin/curl" <<'STUB'
#!/bin/bash
set -euo pipefail
url='' output=''
while (($#)); do
    case "$1" in
        https://*) url=$1 ;;
        -o) shift; output=$1 ;;
    esac
    shift
done
case "$url" in
    */linux-wow-launcher.tar.gz) /bin/cp "$TEST_RELEASE/linux-wow-launcher.tar.gz" "$output" ;;
    */SHA256SUMS) /bin/cp "$TEST_RELEASE/SHA256SUMS" "$output" ;;
    *) echo "Unexpected release URL: $url" >&2; exit 1 ;;
esac
STUB
chmod +x "$fixture/bin/curl"
run_release_installer() {
    PATH="$fixture/bin" HOME="$fixture/home" \
        XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" \
        TEST_LOG="$fixture/packages.log" TEST_BIN="$fixture/bin" \
        TEST_GJS="$fixture/gjs" TEST_CURL="$real_curl" TEST_RELEASE="$fixture/release" TEST_ADW_PRESENT="$fixture/adw-present" \
        /bin/bash "$source_dir/install.sh"
}
output=$(run_release_installer)
[[ $output == *'Downloading the latest GitHub release'* && $output == *'Verifying the release archive.'* ]]
[[ $output == *'Extracting the verified archive.'* && $output == *"$completion" ]]
[[ $(<"$fixture/data/linux-wow-launcher/app/VERSION") == "$expected_version" ]]
mkdir -p "$fixture/data/linux-wow-launcher/games"
printf 'game' > "$fixture/data/linux-wow-launcher/games/user-data"
before=$(wc -l < "$fixture/packages.log")
output=$(run_release_installer)
[[ $output == *'All required dependencies are already available; no packages will be installed.'* ]]
[[ $(wc -l < "$fixture/packages.log") == "$before" ]]
[[ $(<"$fixture/data/linux-wow-launcher/games/user-data") == 'game' ]]
run_installer >/dev/null
[[ $(<"$fixture/data/linux-wow-launcher/app/VERSION") == "$expected_version" ]]
printf '%064d  linux-wow-launcher.tar.gz\n' 0 > "$fixture/release/SHA256SUMS"
if run_release_installer >"$fixture/failed-release.log" 2>&1; then
    echo "Installer accepted an invalid release checksum." >&2
    exit 1
fi
grep -q 'Verifying the release archive.' "$fixture/failed-release.log"
if grep -q 'Installation complete.' "$fixture/failed-release.log"; then
    echo "Installer reported success after a checksum failure." >&2
    exit 1
fi

if command -v script >/dev/null; then
    script_tool=$(command -v script)
    run_installer_tty() {
        # Variables are expanded by the shell inside the pseudo-terminal.
        # shellcheck disable=SC2016
        PATH="$fixture/bin" HOME="$fixture/home" \
            XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" \
            TEST_LOG="$fixture/packages.log" TEST_BIN="$fixture/bin" \
            TEST_GJS="$fixture/gjs" TEST_CURL="$real_curl" TEST_SOURCE="$source_dir" TEST_ADW_PRESENT="$fixture/adw-present" \
            "$script_tool" -q -e -c 'exec /bin/bash "$TEST_SOURCE/install.sh" --from-source="$TEST_SOURCE"' /dev/null
    }
    output=$(TERM=xterm NO_COLOR='' run_installer_tty)
    [[ $output == *$'\033[1;36m'* && $output == *$'\033[1;32m'* ]]
    output=$(TERM=xterm NO_COLOR=1 run_installer_tty)
    [[ $output != *$'\033'* ]]
    output=$(TERM=dumb NO_COLOR='' run_installer_tty)
    [[ $output != *$'\033'* ]]
fi

if command -v gjs >/dev/null && gjs -c 'imports.gi.versions.Gtk="4.0"; imports.gi.Gtk; imports.gi.versions.Adw="1"; const Adw=imports.gi.Adw; if (!Adw.NavigationSplitView || !Adw.Breakpoint) imports.system.exit(1)' >/dev/null 2>&1; then
    fixture="$temporary/real-install"
    mkdir -p "$fixture/bin" "$fixture/home"
    for program in id tar xz sha256sum mktemp mkdir realpath install rm curl gjs; do
        ln -s "$(command -v "$program")" "$fixture/bin/$program"
    done
    run_real_installer() {
        PATH="$fixture/bin" HOME="$fixture/home" GIO_USE_VFS=local \
            XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" \
            /bin/bash "$source_dir/install.sh" --from-source="${1:-$source_dir}"
    }
    run_real_installer >/dev/null
    root="$fixture/data/linux-wow-launcher"
    desktop="$fixture/data/applications/io.github.Slackwise.LinuxWoWLauncher.desktop"
    icon="$fixture/data/icons/hicolor/scalable/apps/io.github.Slackwise.LinuxWoWLauncher.svg"
    mkdir -p "$root/prefix" "$root/games" "$root/backups" "$fixture/config/linux-wow-launcher"
    printf 'game' > "$root/games/user-data"
    printf 'prefix' > "$root/prefix/user-data"
    printf 'backup' > "$root/backups/user-data"
    printf 'settings' > "$fixture/config/linux-wow-launcher/settings.json"
    before=$(sha256sum "$root/app/src/main.js" "$fixture/home/.local/bin/linux-wow-launcher" "$desktop" "$icon" \
        "$root/games/user-data" "$root/prefix/user-data" "$root/backups/user-data" "$fixture/config/linux-wow-launcher/settings.json")
    output=$(run_real_installer)
    after=$(sha256sum "$root/app/src/main.js" "$fixture/home/.local/bin/linux-wow-launcher" "$desktop" "$icon" \
        "$root/games/user-data" "$root/prefix/user-data" "$root/backups/user-data" "$fixture/config/linux-wow-launcher/settings.json")
    [[ $output == *'All required dependencies are already available; no packages will be installed.'* ]]
    [[ $before == "$after" ]]
    original_icon=$(sed -n 's/^Icon=//p' "$desktop")
    [[ $original_icon == "$fixture/data/icons/hicolor/scalable/apps/"*.svg && -f $original_icon ]]
    mkdir -p "$fixture/alternate"
    cp -r "$source_dir/src" "$source_dir/data" "$source_dir/bin" "$source_dir/scripts" \
        "$source_dir/LICENSE" "$source_dir/VERSION" "$fixture/alternate/"
    rm "$fixture/alternate/data/nvidia.svg"
    if run_real_installer "$fixture/alternate" >"$fixture/missing-icon.log" 2>&1; then
        echo "Installer accepted a source missing update artwork." >&2
        exit 1
    fi
    grep -q 'Application source is incomplete: .*data/nvidia.svg' "$fixture/missing-icon.log"
    cmp "$source_dir/data/nvidia.svg" "$root/app/data/nvidia.svg"
    cp "$source_dir/data/nvidia.svg" "$fixture/alternate/data/nvidia.svg"
    printf '\n' >> "$fixture/alternate/data/io.github.Slackwise.LinuxWoWLauncher.svg"
    printf '[Desktop Entry]\nType=Application\nIcon=%s\n' "$original_icon" > \
        "$fixture/data/applications/io.github.Slackwise.LinuxWoWLauncher.battlenet.desktop"
    printf '[Desktop Entry]\nType=Application\nIcon=%s\n' "$original_icon" > \
        "$fixture/data/applications/io.github.Slackwise.LinuxWoWLauncher.curseforge-appimage.desktop"
    run_real_installer "$fixture/alternate" >/dev/null
    updated_icon=$(sed -n 's/^Icon=//p' "$desktop")
    [[ $original_icon != "$updated_icon" ]]
    cmp "$fixture/alternate/data/io.github.Slackwise.LinuxWoWLauncher.svg" \
        "$updated_icon"
    grep -Fx "Icon=$root/app/data/battlenet.png" "$fixture/data/applications/io.github.Slackwise.LinuxWoWLauncher.battlenet.desktop"
    grep -Fx "Icon=$root/app/data/curseforge.png" "$fixture/data/applications/io.github.Slackwise.LinuxWoWLauncher.curseforge-appimage.desktop"
    if command -v desktop-file-validate >/dev/null; then
        desktop-file-validate "$desktop"
    fi
fi
echo "Installer dependency tests passed."
