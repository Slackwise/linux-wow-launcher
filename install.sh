#!/usr/bin/env bash
set -euo pipefail

repo=Slackwise/linux-wow-launcher
root="${XDG_DATA_HOME:-$HOME/.local/share}/linux-wow-launcher"
gaming=false
archon=false
local_source=""
for argument in "$@"; do
    case "$argument" in
        --gaming) gaming=true ;;
        --archon) gaming=true; archon=true ;;
        --from-source=*) local_source=${argument#--from-source=} ;;
        *) echo "Unknown option: $argument" >&2; exit 2 ;;
    esac
done
if [[ $(id -u) == 0 ]]; then
    echo "Run this installer as your normal desktop user, not root." >&2
    exit 1
fi

packages=()
if command -v apt-get >/dev/null; then
    manager=apt
elif command -v pacman >/dev/null; then
    manager=pacman
elif command -v dnf >/dev/null; then
    manager=dnf
else
    manager=manual
fi
need() {
    if ! command -v "$1" >/dev/null; then
        case "$manager" in
            apt) packages+=("$2") ;;
            pacman) packages+=("$3") ;;
            dnf) packages+=("$4") ;;
            manual) echo "Missing dependency: $1. Install it using your distro's package manager." >&2; exit 1 ;;
        esac
    fi
}
need gjs gjs gjs gjs
need curl curl curl curl
need tar tar tar tar
need xz xz-utils xz xz
need sha256sum coreutils coreutils coreutils
if ! command -v gjs >/dev/null || ! gjs -c 'imports.gi.versions.Gtk="4.0"; imports.gi.Gtk' >/dev/null 2>&1; then
    case "$manager" in
        apt) packages+=(gir1.2-gtk-4.0) ;;
        pacman) packages+=(gtk4) ;;
        dnf) packages+=(gtk4) ;;
        manual) echo "GTK 4 introspection is required." >&2; exit 1 ;;
    esac
fi
if $gaming && ! command -v umu-run >/dev/null; then
    need python3 python3 python python3
fi
if $archon && ! command -v 7zz >/dev/null && ! command -v 7z >/dev/null; then
    case "$manager" in
        apt|dnf) packages+=(7zip) ;;
        pacman) packages+=(7zip) ;;
        manual) echo "Archon needs 7-Zip (7zz or 7z)." >&2; exit 1 ;;
    esac
fi
if ((${#packages[@]})); then
    printf 'Only missing dependencies will be installed: %s\n' "${packages[*]}"
    if [[ -n "${SUDO_ASKPASS:-}" ]]; then
        sudo_command=(sudo -A)
    else
        sudo_command=(sudo)
    fi
    case "$manager" in
        apt) "${sudo_command[@]}" apt-get update; "${sudo_command[@]}" apt-get install -y --no-install-recommends "${packages[@]}" ;;
        pacman) "${sudo_command[@]}" pacman -S --needed "${packages[@]}" ;;
        dnf) "${sudo_command[@]}" dnf install "${packages[@]}" ;;
    esac
fi
for program in gjs curl tar xz sha256sum; do
    if ! command -v "$program" >/dev/null; then
        echo "Required dependency is still missing after installation: $program" >&2
        exit 1
    fi
done
gjs -c 'imports.gi.versions.Gtk="4.0"; imports.gi.Gtk'

temporary=$(mktemp -d -t linux-wow-launcher-install-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
if [[ -n "$local_source" ]]; then
    source_dir=$(realpath "$local_source")
else
    url="https://github.com/$repo/releases/latest/download"
    curl -fLsS --proto '=https' --proto-redir '=https' --retry 3 "$url/linux-wow-launcher.tar.gz" -o "$temporary/linux-wow-launcher.tar.gz"
    curl -fLsS --proto '=https' --proto-redir '=https' --retry 3 "$url/SHA256SUMS" -o "$temporary/SHA256SUMS"
    (cd "$temporary"; sha256sum --check --strict SHA256SUMS)
    tar -xzf "$temporary/linux-wow-launcher.tar.gz" -C "$temporary" --no-same-owner
    source_dir="$temporary/linux-wow-launcher"
fi
[[ -f "$source_dir/src/main.js" && -f "$source_dir/src/core.js" && -f "$source_dir/bin/linux-wow-launcher" ]]
mkdir -p "$root/app/src/distros" "$root/app/data" "$HOME/.local/bin" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/applications" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
install -m 644 "$source_dir/src/"*.js "$root/app/src/"
install -m 644 "$source_dir/src/distros/"*.js "$root/app/src/distros/"
install -m 755 "$source_dir/bin/linux-wow-launcher" "$HOME/.local/bin/linux-wow-launcher"
install -m 644 "$source_dir/LICENSE" "$root/app/LICENSE"
install -m 644 "$source_dir/data/io.github.Slackwise.LinuxWoWLauncher.svg" "$root/app/data/"
install -m 644 "$source_dir/data/io.github.Slackwise.LinuxWoWLauncher.svg" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps/"
# GJS writes Exec quoting correctly even when HOME contains spaces or percent signs.
export LWL_DESKTOP_BIN="$HOME/.local/bin/linux-wow-launcher"
gjs -m "$source_dir/scripts/install-desktop.js"
echo "Installed Linux WoW Launcher. Open it from your application menu."
echo "Or run: \"$HOME/.local/bin/linux-wow-launcher\""
echo "Proton, UMU, Battle.net and Archon are not downloaded until requested in the app."
echo "The app will ask before installing missing Python or 7-Zip system packages for a requested feature."
