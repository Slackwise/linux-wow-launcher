#!/usr/bin/env bash
set -euo pipefail

heading_color='' success_color='' reset_color=''
error_color='' error_reset=''
if [[ -t 1 && ${TERM:-dumb} != dumb && -z ${NO_COLOR:-} ]]; then
    heading_color=$'\033[1;36m'
    success_color=$'\033[1;32m'
    reset_color=$'\033[0m'
fi
if [[ -t 2 && ${TERM:-dumb} != dumb && -z ${NO_COLOR:-} ]]; then
    error_color=$'\033[1;31m'
    error_reset=$'\033[0m'
fi
step() { printf '\n%s[%s/4] %s%s\n' "$heading_color" "$1" "$2" "$reset_color"; }
info() { printf '  %s\n' "$1"; }
error() { printf '%sError:%s %s\n' "$error_color" "$error_reset" "$1" >&2; }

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
        *) error "Unknown option: $argument"; exit 2 ;;
    esac
done
if [[ $(id -u) == 0 ]]; then
    error "Run this installer as your normal desktop user, not root."
    exit 1
fi

step 1 "Checking system dependencies"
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
info "Package manager: $manager"
need() {
    if ! command -v "$1" >/dev/null; then
        case "$manager" in
            apt) packages+=("$2") ;;
            pacman) packages+=("$3") ;;
            dnf) packages+=("$4") ;;
            manual) error "Missing dependency: $1. Install it using your distro's package manager."; exit 1 ;;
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
        manual) error "GTK 4 introspection is required."; exit 1 ;;
    esac
fi
if ! command -v gjs >/dev/null || ! gjs -c 'imports.gi.versions.Adw="1"; const Adw=imports.gi.Adw; if (!Adw.NavigationSplitView || !Adw.Breakpoint) imports.system.exit(1)' >/dev/null 2>&1; then
    case "$manager" in
        apt) packages+=(gir1.2-adw-1) ;;
        pacman|dnf) packages+=(libadwaita) ;;
        manual) error "libadwaita 1.4 or newer with introspection is required."; exit 1 ;;
    esac
fi
if $gaming && ! command -v umu-run >/dev/null; then
    need python3 python3 python python3
fi
if $archon && ! command -v 7zz >/dev/null && ! command -v 7z >/dev/null; then
    case "$manager" in
        apt|dnf) packages+=(7zip) ;;
        pacman) packages+=(7zip) ;;
        manual) error "Archon needs 7-Zip (7zz or 7z)."; exit 1 ;;
    esac
fi
if ((${#packages[@]})); then
    info "Installing only missing dependencies: ${packages[*]}"
    info "Administrator authorization may be required."
    if [[ -n "${SUDO_ASKPASS:-}" ]]; then
        sudo_command=(sudo -A)
    else
        sudo_command=(sudo)
    fi
    case "$manager" in
        apt)
            info "Refreshing APT package indexes."
            "${sudo_command[@]}" apt-get update
            "${sudo_command[@]}" apt-get install -y --no-install-recommends "${packages[@]}"
            ;;
        pacman) "${sudo_command[@]}" pacman -S --needed "${packages[@]}" ;;
        dnf) "${sudo_command[@]}" dnf install "${packages[@]}" ;;
    esac
else
    info "All required dependencies are already available; no packages will be installed."
fi
for program in gjs curl tar xz sha256sum; do
    if ! command -v "$program" >/dev/null; then
        error "Required dependency is still missing after installation: $program"
        exit 1
    fi
done
gjs -c 'imports.gi.versions.Gtk="4.0"; imports.gi.Gtk'
if ! gjs -c 'imports.gi.versions.Adw="1"; const Adw=imports.gi.Adw; if (!Adw.NavigationSplitView || !Adw.Breakpoint) imports.system.exit(1)'; then
    error "libadwaita 1.4 or newer with introspection is required. Install it using your distro's package manager."
    exit 1
fi

step 2 "Preparing application source"
temporary=$(mktemp -d -t linux-wow-launcher-install-XXXXXX)
trap 'rm -rf -- "$temporary"' EXIT
if [[ -n "$local_source" ]]; then
    source_dir=$(realpath "$local_source")
    info "Using local source: $source_dir"
else
    url="https://github.com/$repo/releases/latest/download"
    info "Downloading the latest GitHub release and its SHA-256 checksum."
    curl -fLsS --proto '=https' --proto-redir '=https' --retry 3 "$url/linux-wow-launcher.tar.gz" -o "$temporary/linux-wow-launcher.tar.gz"
    curl -fLsS --proto '=https' --proto-redir '=https' --retry 3 "$url/SHA256SUMS" -o "$temporary/SHA256SUMS"
    info "Verifying the release archive."
    (cd "$temporary"; sha256sum --check --strict SHA256SUMS)
    info "Extracting the verified archive."
    tar -xzf "$temporary/linux-wow-launcher.tar.gz" -C "$temporary" --no-same-owner
    source_dir="$temporary/linux-wow-launcher"
fi
for required in src/main.js src/core.js bin/linux-wow-launcher scripts/install-desktop.js \
    data/io.github.Slackwise.LinuxWoWLauncher.svg data/proton.png data/ATTRIBUTION.txt data/umu.svg data/nvidia.svg data/battlenet.png data/archon.png \
    data/wow-retail.png data/wow-forever.png data/wow-classic.png; do
    if [[ ! -f "$source_dir/$required" ]]; then
        error "Application source is incomplete: $source_dir/$required"
        exit 1
    fi
done

step 3 "Installing application files"
info "Application: $root/app"
mkdir -p "$root/app/src/distros" "$root/app/data" "$root/app/scripts" "$HOME/.local/bin" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/applications" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
install -m 644 "$source_dir/src/"*.js "$root/app/src/"
install -m 644 "$source_dir/src/distros/"*.js "$root/app/src/distros/"
install -m 755 "$source_dir/bin/linux-wow-launcher" "$HOME/.local/bin/linux-wow-launcher"
install -m 644 "$source_dir/LICENSE" "$root/app/LICENSE"
install -m 644 "$source_dir/data/"*.svg "$root/app/data/"
install -m 644 "$source_dir/data/"*.png "$root/app/data/"
install -m 644 "$source_dir/data/ATTRIBUTION.txt" "$root/app/data/"
install -m 644 "$source_dir/scripts/install-desktop.js" "$root/app/scripts/"
if [[ -f "$source_dir/VERSION" ]]; then
    install -m 644 "$source_dir/VERSION" "$root/app/VERSION"
else
    rm -f -- "$root/app/VERSION"
fi

step 4 "Creating the application-menu icon"
info "Installing the icon and desktop entry for this user."
install -m 644 "$source_dir/data/io.github.Slackwise.LinuxWoWLauncher.svg" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps/"
# GJS writes Exec quoting correctly even when HOME contains spaces or percent signs.
export LWL_DESKTOP_BIN="$HOME/.local/bin/linux-wow-launcher"
gjs -m "$root/app/scripts/install-desktop.js"
printf '\n%sInstallation complete.%s\n' "$success_color" "$reset_color"
info "Open 'Linux WoW Launcher' from the application menu to continue."
