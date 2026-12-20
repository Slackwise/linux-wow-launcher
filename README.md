# Linux WoW Launcher

A GTK 4 desktop app written in JavaScript (GJS). No compilation, npm, Electron,
Steam installation, or system Wine is required.

## Install

After the first `v*` GitHub release is published, copy and paste:

```sh
curl -fLsS https://github.com/Slackwise/linux-wow-launcher/releases/latest/download/install.sh -o /tmp/linux-wow-launcher-install.sh && bash /tmp/linux-wow-launcher-install.sh
```

For inspection before execution, download the script, read it, then run it.
The default installer installs only missing base dependencies for the GTK app
and its downloads. The app asks before installing missing Python or 7-Zip
packages when you request a feature that needs them. Advanced installation
flags `--gaming` and `--archon` can still prepare those dependencies up front.
Re-running the installer updates the app without removing games or settings.
The release archive is SHA-256 checked before installation. This checks
integrity, not an independent publisher signature.
The installer reports each step and uses color in supported terminals; set
`NO_COLOR=1` to disable color. Redirected output is always plain text.

Supported targets are **x86_64 Ubuntu 26.04, Arch Linux, CachyOS, and Fedora**.
Other distributions
can run it after manually providing the missing dependencies; universal
compatibility is not guaranteed.

Only missing dependencies are requested from the system package manager:

| Feature | Dependencies |
| --- | --- |
| Window and downloads | GJS, GTK 4 and libadwaita 1.4+ introspection, curl, tar, xz, coreutils |
| Proton outside Steam | Existing `umu-run`, or Python 3 for the downloaded portable UMU |
| Battle.net | Host 32-bit C/Vulkan runtime and graphics libraries matching the installed driver |
| Windows Archon extraction | 7-Zip (`7zz` or `7z`) |

Ubuntu uses APT (`gjs`, `gir1.2-gtk-4.0`, `gir1.2-adw-1`, `curl`, `tar`, `xz-utils`, `coreutils`).
Arch and CachyOS use pacman (`gjs`, `gtk4`, `libadwaita`, `curl`, `tar`, `xz`, `coreutils`).
Fedora uses DNF (`gjs`, `gtk4`, `libadwaita`, `curl`, `tar`, `xz`, `coreutils`).
For optional features, the app installs `python3` on Ubuntu or `python` on
Arch/CachyOS, and `7zip` on either, only if their commands are missing.
Fedora uses `python3` and `7zip` for those optional features.
An existing system UMU skips the portable UMU Python check.

Before installing or launching Battle.net (including its desktop shortcut), the
app checks the installed packages and asks before adding missing 32-bit runtime
libraries. A complete setup does not prompt or reinstall anything.

- Ubuntu: `libc6:i386`, `libvulkan1:i386`, and 32-bit counterparts of the installed
  Mesa/NVIDIA Vulkan packages. Confirmation includes enabling `i386` when needed
  and refreshing APT indexes. NVIDIA libraries are pinned to the installed native
  version; a simulated transaction must not remove or upgrade existing packages.
  If setup fails after enabling `i386`, that package architecture remains enabled.
- Arch/CachyOS: `lib32-glibc`, `lib32-vulkan-icd-loader`, and matching
  `lib32-vulkan-radeon`, `lib32-vulkan-intel`, `lib32-vulkan-nouveau`, or
  `lib32-nvidia-utils`. Enable the `multilib` repository using distro tools first.
  The app does not edit repositories, refresh pacman indexes, or perform a system
  upgrade; incompatible package versions require a manual full system update.
- Fedora: `glibc.i686`, `vulkan-loader.i686`, and counterparts of installed
  Mesa or RPM Fusion NVIDIA libraries, using existing repositories only.
  NVIDIA libraries are pinned to the native version. Fedora Atomic setup is manual.

An unrecognized/custom graphics installation requires manual runtime setup;
the app does not guess a NVIDIA driver branch or install a kernel driver.
When packaged NVIDIA libraries are present, setup selects their matching
32-bit counterpart rather than also requiring Mesa's 32-bit Vulkan drivers.

System package installation requires administrator authorization; the base
installer uses sudo. User-local application files do not need elevated privileges.
Inside the app, package installation requires confirmation and a system
authorization prompt using `pkexec` (normally available on GNOME), or
`sudo -A` when an askpass helper is configured. If neither is available,
the app reports the required package so you can install it manually.
Nothing downloads Proton or Windows apps just by installing or opening the UI.
The app makes scheduled read-only update checks as described below.
An appropriate Vulkan-capable graphics driver must already be installed.
UMU downloads Valve's matching Steam Linux Runtime on first execution.
That runtime and Proton require substantial disk space, internet access and
working unprivileged namespaces; locked-down container environments may not work.

## Use

The interface uses the same libadwaita split view and header bars as GNOME Settings,
with **WoW Games**,
**WoW Apps**, **Updates**, **Troubleshooting**, and **Preferences** pages.
Each page uses grouped lists, symbolic icons, and contextual action menus;
a compact status bar remains visible at the bottom.
It follows the system's light, dark and high-contrast preferences. The sidebar
collapses on narrow windows; the resizable window has no maximize button and
scrolls as more clients or update results appear. If an existing installation
was updated without libadwaita, rerun the installer to add the missing dependency.

Application rows use the bundled Battle.net, Archon, CurseForge, and known WoW
edition icons. Unrecognized WoW editions can use icons extracted from their
executables and cached locally. Selecting a client,
installing an app, or choosing **Recreate desktop icons** refreshes them.
Unavailable artwork uses a symbolic fallback.

**Troubleshooting > Wine / Proton > Force Stop All** terminates the launcher's
shared Windows session after confirmation. This stops Battle.net, games, Archon
and Windows CurseForge; unsaved work can be lost and downloads interrupted.
It does not stop unrelated Wine prefixes or native Linux companions.

Use **Troubleshooting > Report bug** after reproducing a problem. The launcher
saves a private text report in your Downloads folder, opens that folder, and
opens the configured GitHub bug-report form. Review the report and attach it
manually; GitHub requires an account and nothing is uploaded automatically.
Reports include system/version details, bounded recent launcher/launch logs,
and available Archon logs, not settings or registry files. Home paths and obvious
credentials are redacted, but logs may still contain private information.
New launch output is saved under
`~/.local/share/linux-wow-launcher/logs/`; earlier crashes cannot be recovered
unless the application already wrote its own logs.

1. Open **Linux WoW Launcher** from the application menu.
2. Click **Install** in the **Battle.net** section. The latest stable generic x86_64
   Proton-CachyOS SLR build and portable UMU are downloaded if absent.
   Complete Blizzard's Windows setup and close Battle.net to finish the operation.
3. Launch Battle.net and install whichever WoW editions you want there.
4. Use the menu beside **Retail** or **Forever** to select an existing client
   executable, including clients on another disk. Default `_retail_` / `_forever_` clients
   in the managed prefix are also detected automatically. Installed editions
   are grouped as Retail, Forever, and Classic (including Classic Era and
   Anniversary). Unrecognized editions appear under **Other editions**.
   PTR and beta clients are hidden by default; enable **Show PTR / Beta clients**
   to show them and create their application-menu shortcuts. The preference is
   remembered. Use **Find / locate** for other install locations. The launcher
   does not download the games itself.
5. In **External Apps**, click **Install** beside **Archon**. Like the referenced
   [Archon updater](https://github.com/Slackwise/archon-linux-updater), this
   extracts the Windows NSIS installer and its `$PLUGINSDIR/app-64.7z` payload.
   It runs the resulting Windows Archon executable through the same Proton prefix.
   This does not install the Overwolf desktop application separately; Archon's
   standalone Windows package itself includes Overwolf components.

Archon and the selected CurseForge version each show **Install**, **Launch**, or
**Force Stop** according to their detected state. Their ellipsis menus offer
reinstall and uninstall, with confirmation. Archon removal keeps its user
settings. CurseForge removal deletes the managed AppImage, removes the Ubuntu
package with authorization, or runs the Windows vendor uninstaller; Windows
removal requires that uninstaller to be present. User settings are kept where
the vendor uninstaller permits.

The Battle.net button changes from **Install** to **Launch** once the launcher
is detected. When Battle.net or its Agent is running in this launcher's prefix,
the button offers **Force Stop**, with confirmation; this can interrupt downloads
and updates but does not stop WoW. Both install and launch actions, along with
reset and reinstall, remain available in the adjacent menu; **Launch** is
disabled until Battle.net is installed and stopped.
Closing the launcher during an operation asks for confirmation because the
operation may be interrupted or left incomplete, unless tray mode is active.

Enable **Keep running in the tray** to keep the launcher running when its window is
closed. The tray menu can reopen the window, launch installed apps, check for
updates, or quit the launcher. Its **Force Stop** actions ask for confirmation
and can interrupt updates or lose unsaved work. They target detected processes
owned by your user and recheck process identity before stopping them.
Scheduled update notifications continue while the window is hidden.

Tray mode requires a desktop StatusNotifier/AppIndicator host. On GNOME, enable
an AppIndicator extension (Ubuntu commonly includes one). If no host is
available, closing the window quits normally; if the host disappears while the
window is hidden, the window reopens so the launcher remains accessible.

Application-menu icons launch detected WoW editions through Battle.net, Battle.net
and Archon through Proton, and installed CurseForge versions in their selected mode,
without first opening the launcher window. Use **Troubleshooting >
Recreate desktop icons** after installing games or deleting
shortcuts. It recreates the launcher entry, installed-client entries and artwork.
Proton launches use `run` rather than `waitforexitandrun`, so WoW and external
Windows apps can start while Battle.net is open in the shared prefix.

Game **Launch** buttons remain available when files are missing. They offer
**Find existing files** or **Install via Battle.net**; installing Battle.net
first requires confirmation, and missing system packages have their own
authorization prompts. Game **Launch** requests Retail, Forever or Classic from
Battle.net, starting Battle.net if needed. If sign-in or a game update is needed,
finish it in Battle.net. For Classic Era, Anniversary, PTR, beta and other editions,
Battle.net opens so you can select the exact edition and press Play; its command
line cannot reliably launch those editions. Each game's ellipsis menu also offers
**Launch directly (Proton)**, which does not require Battle.net. After installing a game through Battle.net, click Launch
again; use Find / locate if its files are outside the managed prefix.

Enable **Start companions with games** to start Archon and the selected
CurseForge installation before requesting a game launch, including direct
launches and application-menu shortcuts. The game launch does not wait for
addon updates. If a companion cannot start, the launcher warns and continues.
CurseForge's app provides **Update All** in its interface; no documented
command-line option for that action was found.

The app checks for running selected games every two seconds, including games
started outside this app. Their buttons change to **Force Stop**. Stopping
requires confirmation, terminates only matching game processes owned by your
user, and can lose unsaved progress or settings. Battle.net and other games
are not stopped. Process identity is rechecked before sending the stop signal.

For a complete shared WoW install, the launcher exposes the folder containing
`.build.info`, `.product.db` and `Data` at
`C:\Program Files (x86)\World of Warcraft` in the Proton prefix. The bridge is
refreshed when a client is selected and before Battle.net starts. It replaces
only the launcher's existing per-edition symlinks, and only when the full game
root is present; unexpected files are preserved and reported rather than
removed. When editions are in separate roots, they cannot share this single
Battle.net install location; use one complete shared WoW folder.

Before Battle.net starts, the launcher copies the installed WoW product records
from the shared install's `.product.db` into Battle.net Agent's
`ProgramData/Battle.net/Agent/product.db`, preserving other registered
products. This avoids relying on Battle.net's **Locate Game** flow, which can
reject an otherwise complete install with error 2800. The original Agent
database is backed up under
`~/.local/share/linux-wow-launcher/backups/battlenet/` before any change. The
launcher only updates this file when no Battle.net or Agent process in its
Proton prefix is running. If it reports that Battle.net or Agent is still active, fully exit
them (including the tray/Agent process) and launch Battle.net from this app
again. The game files and their `.product.db` are not modified.

Battle.net stores preferences in
`prefix/drive_c/users/steamuser/AppData/Roaming/Battle.net/Battle.net.config`,
while game registration is kept separately in
`prefix/drive_c/ProgramData/Battle.net/Agent/product.db`.
Battle.net, Archon, CurseForge, and known WoW editions use the bundled icons.
Unknown WoW editions can use extracted icons. If an icon cannot be read, a
generic icon is used and recreation reports the problem.
These are standard `.desktop` entries, not
files copied to the physical desktop (GNOME desktop-icon support is optional).
Desktop entries refer directly to the applicable icon, and installation
refreshes the user icon theme. If a running window still shows an old icon after
updating, close and reopen the launcher.

Archon discovers `C:\Program Files (x86)\World of Warcraft\_retail_` and
`_forever_` on a fresh profile. Selecting external clients creates symlinks at
those locations so its own discovery points to the real client folders, including
their Logs and Interface directories. Actual game folders are never overwritten.
Existing manually overridden Archon paths are preserved; change them in Archon's
Settings if necessary. This does not promise Windows-only overlay/process
injection features will work on Linux. Close Archon and other Windows apps before
updating Archon or Proton.

### CurseForge

In **External Apps**, select a CurseForge version, then click **Install** and confirm:

- On Ubuntu, the official `.deb` installs system-wide through APT, including
  any required dependencies. Administrator authorization is required and the
  package's maintainer scripts run as root. The launcher never removes it.
- The official Linux AppImage is stored user-locally and runs without FUSE.
  CurseForge officially supports Ubuntu; using it on Arch, CachyOS, Fedora or
  other distributions is experimental and may not work.
- The Windows installer runs through Proton in the launcher prefix. The vendor's
  download currently contains an older installer; compatibility and updates are
  not guaranteed. If automatic detection fails, use **Locate Windows CurseForge**
  in the menu beside CurseForge to select `CurseForge.exe` inside the launcher prefix.

CurseForge downloads use vendor HTTPS without an independently verified
checksum. In CurseForge, add each WoW game folder manually if it is not detected.
Installation only happens when requested; opening the launcher does not download it.

### Debugging Battle.net launch

To see UMU and Proton diagnostics live, close Battle.net and run the default
installed launcher executable directly with its managed prefix and Proton
(this diagnostic command requires Python 3):

```bash
root="${XDG_DATA_HOME:-$HOME/.local/share}/linux-wow-launcher"
proton="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["directory"])' "$root/proton.json")"
exe="$root/prefix/drive_c/Program Files (x86)/Battle.net/Battle.net Launcher.exe"
if command -v umu-run >/dev/null; then
    umu=(umu-run)
else
    umu=(python3 "$root/umu/umu-run")
fi
(cd "$(dirname "$exe")" && WINEPREFIX="$root/prefix" PROTONPATH="$proton" \
    PROTON_VERB=run GAMEID=umu-default STORE=none "${umu[@]}" "$exe")
```

The command runs Battle.net and may update its own files. If UMU reports it
cannot execute its `i386-linux-gnu` helper, check for the host's 32-bit
loader and Vulkan/graphics drivers. On Ubuntu, `dpkg --print-foreign-architectures`
shows whether `i386` is enabled. Battle.net browser logs are under
`prefix/drive_c/users/steamuser/AppData/Local/Battle.net/Logs/`. Logs can
contain private information; review and redact them before sharing.

### Startup and update checks

The app automatically checks its own latest GitHub release first, then checks
Proton-CachyOS, launcher-managed UMU, and NVIDIA driver status once per
scheduled day, around **9 a.m. Pacific time** (PST/PDT).
If the app is closed, it catches up on the next launch. A failed check is not
retried automatically until the next scheduled day, and an early catch-up
prevents another automatic check that day. Use **Updates > Check for updates**
to recheck at any time. While checks
or other operations run, the app shows an activity bar and temporarily disables
other controls. The bar indicates activity, not a percentage; controls return
when processing finishes. Running games do not keep the controls disabled.
Errors are shown independently, never as "up to date."
Only metadata and package indexes are checked automatically, not application
binaries. Installation and system changes always require confirmation.

When a launcher update is available, review it and choose **Update**. The app
checks the release archive against GitHub's published SHA-256 digest and
replaces its user-local files, preserving games, settings and compatibility
tools. Restart the launcher to use the new version. Release tags are included
in packaged and source installations; older installations without a version
file are offered the latest release. A newer source version is not offered an
older numbered release. Updating changes the installed
copy, not a development checkout. As with the installer, the digest verifies
integrity, not an independent publisher signature.

The **Updates** page shows the status of each check, including
checks not yet run, available updates and failures. Indicators and update
actions appear on the right of their corresponding rows.
Its sidebar badge counts update categories (launcher, Proton, UMU, and NVIDIA),
not individual packages or check failures. If a later check fails, the last known
pending count is kept until that category is checked successfully.
**Details** opens the full result; **Application menu > View update details** is
also available. Proton and portable UMU updates require confirmation
and stay user-local. Older Proton versions and game files stay. Portable UMU
installed before version tracking was added is offered a refresh because its
version is unknown. A system `umu-run` is managed by its package manager instead
and is not replaced or checked against upstream by the app. If UMU is absent,
the app downloads it only when needed.

Newly detected updates also send system toast notifications, deduplicated within
the session. While the app is running, clicking a toast opens update details;
it never installs automatically.
Enable notifications for Linux WoW Launcher in your desktop settings and turn
off Do Not Disturb to see banners. Install the app locally for its desktop
identity and icon.

NVIDIA checks detect graphics hardware and the loaded kernel driver first:

- **Ubuntu:** compares installed NVIDIA packages with candidates in the local
  APT indexes and shows `ubuntu-drivers` recommendations when that tool is
  available. Cached results are explicitly labelled and may be stale. A confirmed
  update refreshes APT indexes, then upgrades the installed driver metapackage
  selection and applicable packages. The app does not silently select a different
  recommended branch. If no driver is loaded or packaged, it can offer the
  Ubuntu-recommended package. Loaded unmanaged drivers require manual migration.
- **Arch/CachyOS:** uses `checkupdates` when already installed for fresh repository
  data in a separate check database. Without it, cached `pacman -Qu` results are
  labelled potentially stale. Updates are **advisory-only**: use your distro's
  system-update or hardware tools yourself. The app never starts a driver or
  full-system upgrade on these distributions.
- **Fedora:** compares installed NVIDIA RPM packages with cached DNF candidates,
  retaining multilib package identities. A confirmed update refreshes metadata
  and upgrades those packages without enabling vendor switching or automatic
  package erasure. It does not add RPM Fusion or other repositories, guess a
  driver series, or migrate unmanaged drivers. Missing drivers/repositories and
  Fedora Atomic systems require manual setup using distro tools. Allow `akmods`
  to finish building the kernel module before restarting.

These checks install no extra utilities. Driver updates use the distro package
manager with administrator authorization, never NVIDIA's standalone installer.
Kernel/dependency changes may require a restart; the app never restarts the
system automatically. Secure Boot may require driver-key enrollment using the
distro's tools. Close Windows applications before updating.

**Troubleshooting** includes a Battle.net state reset and, on Ubuntu,
**Repair NVIDIA drivers**. Repair uses Ubuntu's unambiguous recommended
driver and simulates reinstalling its installed libraries, kernel modules and
integration packages using cached APT indexes. Review the complete proposed
installations and removals before confirming; it may switch driver branches.
The plan is checked again before administrator authorization, and unrelated
package removals are refused. No automatic reboot or autoremove is performed.
Restart afterward; Secure Boot may require key enrollment. If APT cannot plan
the repair, use Ubuntu Additional Drivers and your package manager.

### Utilities and maintenance

The menus beside Battle.net, WoW editions and CurseForge contain actions
for those items. Application-wide actions are in the header's application menu:

- **Reset Battle.net configs and state:** clears Battle.net user settings,
  login state, Agent data, Blizzard caches and Battle.net-specific registry
  sections in the launcher-owned prefix. It preserves launcher binaries, WoW
  files/settings, Archon and other registry sections.
- **Reset and reinstall Battle.net:** downloads the current installer first,
  then resets state and removes old launcher binaries. Complete the Windows
  installer again. A failed initial download leaves the existing launcher intact.
- **Back up / restore WoW settings:** saves each client's `WTF` and `Interface`
  folders (including addons) outside the game install. Restore replaces rather
  than merges those folders, automatically backs up current settings, and rolls
  back replacement failures. Backups can be restored after reinstalling and
  selecting the client again.
- **Delete WoW game files:** shows the actual resolved install root and requires
  confirmation before deleting **everything in that root**, including shared
  Data, all editions, settings and addons. This also applies to externally
  selected installs. Back up settings first. Backups stored by this app are kept.
  Install the game again using Battle.net.
- **Recreate desktop icons:** recreates the launcher and installed-client entries
  and the original icon artwork; missing clients have their stale entries removed.
- **Uninstall Linux WoW Launcher:** choose app-only removal or full removal of
  the launcher's managed Proton, UMU, Wine prefix, Battle.net, Archon, user-local CurseForge, game files,
  backups and settings. The app, command, desktop entries and icon are removed
  in both cases. Full removal permanently deletes moved WoW installs, including
  their settings and addons; old-location symlinks to them become broken.
  External game folders and system packages are never removed. The shared UMU
  runtime cache can be removed separately after an additional prompt; other
  launchers may need to download it again. Only UMU's known Steam runtime
  directories are removed; its shared compatibility tools are kept. Mounted
  filesystems inside removal targets must be unmounted first. Unrecognized
  top-level files in the launcher data directory are preserved.

Maintenance actions are unavailable while this launcher has Windows applications
running. Close applications launched by Steam, Faugus or other tools yourself
before proceeding; the app does not terminate them.

### Locate and move existing installations

Use **Find, locate or move WoW installs** to scan native, Snap and Flatpak Steam
prefixes, Steam's additional libraries from `libraryfolders.vdf`, `~/Faugus/`,
and UMU-style prefixes under `~/Games/` and `~/Games/umu/`. These are bounded
standard-location scans, not a recursive scan of every disk. Use **Browse** for
custom locations. For a legacy root-level executable, select its WoW/Forever
edition in the picker.

For a Windows disk, choose **Windows drives...** and select an NTFS volume.
Unmounted volumes are mounted read-only only after confirmation, potentially
with a system authorization prompt. Already-mounted volumes are scanned as
they are; the launcher does not remount them. The search checks common WoW,
Games, Blizzard and Program Files locations. Use **Browse** for custom paths.
Locked BitLocker volumes must be unlocked separately. A drive mounted by the
launcher remains mounted until you unmount it. Shut Windows down fully rather
than leaving it hibernated or in Fast Startup to avoid inconsistent files.

Select an installation and choose **Copy into launcher** to copy every edition,
shared Data, settings and addons into managed storage without moving or deleting
the source. The copy needs enough free space and is never merged with an
existing destination. Afterwards, use Battle.net's **Locate Game** if required.
Symlinks in `Interface` and `WTF` (including links to those directories) are
excluded before copying, without reading or following their targets or changing the source. Regular settings
and addons are still copied. Symlinks elsewhere in the install block copying,
so the copied game cannot silently depend on its original files.
Failed copies delete their partial staging directory and leave the source
untouched; retries start over rather than resuming. A forced termination may
leave an unused staging directory.
`lsblk` is required for drive detection; read-only mounting also requires
`udisksctl` and `findmnt`; safe copying requires `find` (findutils). If drive
tools are unavailable, mount the drive manually and use **Browse**. The app
does not install these tools automatically.

Choose **Use existing files** to update shortcuts and Archon paths without moving
the install, or **Move into launcher** to preview and confirm relocation.
The entire install root moves to the app's `games/World of Warcraft/` (or
`games/World of Warcraft Forever/` for a Forever-only install). Selecting
any detected edition folder also includes its parent install and shared Data.
Existing destinations are never merged or overwritten. Across filesystems,
the app copies into staging before committing and removing the original.
A symlink remains at the old path for existing launchers; client selections,
shortcuts and Archon discovery paths are updated. Battle.net may still require
**Locate Game** to register the moved install.

Downloads use upstream HTTPS endpoints. GitHub release downloads require their
published SHA-256 digests; missing/changed assets or failed checksums are errors,
not silent substitutions. Blizzard's dynamic installer does not publish a
GitHub digest and is fetched directly over HTTPS. No Windows client binaries
are redistributed in this project's releases.

## Locations

- App, Proton versions, UMU, Archon metadata and shared Wine prefix:
  `${XDG_DATA_HOME:-~/.local/share}/linux-wow-launcher/`
- Settings: `${XDG_CONFIG_HOME:-~/.config}/linux-wow-launcher/settings.json`
- Automatic-check schedule: `${XDG_CONFIG_HOME:-~/.config}/linux-wow-launcher/update-schedule.json`
- Moved games and settings backups: `games/` and `backups/` inside the app's data directory
- User-local CurseForge AppImage: `curseforge/` inside the app's data directory
- Entry point: `~/.local/bin/linux-wow-launcher`
- Application icons/entries: the XDG data directory's `icons/` and `applications/`
- UMU's runtimes: `${UMU_FOLDERS_PATH:-${XDG_DATA_HOME:-~/.local/share}}/umu` (managed by UMU)

Proton updates retain earlier versions and the prefix; they do not migrate or
delete game installations. All clients share the launcher-owned prefix.
Third-party prefix configuration is not imported or reset. An explicitly
confirmed move replaces only its original WoW directory with a symlink.
Launch errors appear in the window or as a desktop notification for direct
shortcuts, and commands print diagnostics to stderr.

## Develop and release

```sh
gjs -m src/main.js
gjs -m tests/core.test.js
gjs -m tests/maintenance.test.js
gjs -m tests/updates.test.js
bash tests/install.test.sh
bash tests/release.test.sh
gjs -m src/main.js --smoke-test
dbus-run-session -- gjs -m tests/notifications.test.js
bash scripts/package.sh
bash install.sh --from-source="$PWD"
```

The smoke test opens the real GTK window and exits automatically. CI uses Xvfb
for a headless display. It does not download or run proprietary Windows apps.
The workflow validates and uploads `linux-wow-launcher.tar.gz`, `SHA256SUMS`,
and `install.sh` only on numbered version-tag pushes such as `v1` or `v12`,
then publishes a GitHub release. Branch pushes and PRs do not run Actions.
The archive contains interpreted source and an
SVG; there is no application build step.

The tracked `VERSION` file contains the release tag (for example `v1`), also
shown at the top of the window. To release, use the VS Code **Release: Publish to
GitHub** task or run `perl scripts/release.pl` from a clean development branch.
The script checks the latest published release through GitHub's API. If the
version is not greater, it prompts for a new integer, updates `VERSION`, and
stops so you can review and commit it. The **Release: Bump Version** task
(`perl scripts/release.pl --bump`) does this separately.

After committing, run the release task again. It confirms the commit, creates
an annotated tag, and atomically pushes that tag and the commit to `origin/prod`.
If `prod` has diverged, publishing requires typing `overwrite prod` and uses a
force-with-lease push; the old branch history may become unreachable, but
existing tags are not moved. A concurrent change to `prod` aborts the push.
The local branch is not switched or reset. If a push fails, inspect the remote
before removing the local tag and retrying. GitHub API access and Git push
credentials are required.

Runtime distro behavior lives in [src/distros/](src/distros/): separate Ubuntu,
Arch/CachyOS and Fedora adapters handle package dependencies and NVIDIA checks.
Shared application code dispatches to them; the initial installation script
retains its own distro-specific dependency setup.

### Hidden notification previews

From the repository, preview actual desktop toasts and in-app update indicators:

```sh
gjs -m src/main.js --test-update-notifications=ubuntu
```

Scenarios: `launcher`, `proton`, `umu`, `ubuntu`, `arch`, `fedora`, `up-to-date`, and `errors`.
Previews are visibly marked, skip network checks, and disable software
installation, launches and maintenance. Recheck from the application menu to repeat them.
These developer flags are intentionally absent from normal command-line help.

In VS Code, use **Terminal > Run Task** and select a **Toasts** preview task.
The notification regression task uses a private D-Bus service: it verifies native
payload delivery and UI behavior without showing real desktop toasts or changing
system packages.

## Disclaimer

Linux WoW Launcher is an unofficial community project. It is not affiliated with,
endorsed by, or sponsored by Blizzard Entertainment or the developers of the
other applications it supports.

World of Warcraft, Battle.net, and other product names, trademarks, logos,
artwork, and icons belong to their respective owners. References to these
products identify compatible games and applications; they do not imply endorsement.
Third-party applications and artwork retain their own licenses and are not
covered by this repository's license. This disclaimer does not grant permission
to use or redistribute third-party assets.

Battle.net, Archon, CurseForge, and WoW icons are bundled in releases. Other
desktop shortcut icons may come from user-installed software and are stored locally.
The Updates page uses a cropped Proton logo attributed to Valve Software and
CodeWeavers by [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:ProtonLogo.jpg),
under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The NVIDIA artwork is from
[Simple Icons](https://github.com/simple-icons/simple-icons), distributed under
[CC0 1.0](https://github.com/simple-icons/simple-icons/blob/develop/LICENSE.md);
the color was added here. The UMU monogram is custom, not an official logo.
See [data/ATTRIBUTION.txt](data/ATTRIBUTION.txt) for artwork attribution.

See [LICENSE](LICENSE) for this repository's license.
