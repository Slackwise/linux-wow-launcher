import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const temporary = GLib.dir_make_tmp('linux-wow-launcher-maintenance-tests-XXXXXX');
const home = `${temporary}/home`;
GLib.mkdir_with_parents(home, 0o700);
GLib.setenv('HOME', home, true);
GLib.setenv('XDG_DATA_HOME', `${home}/.local/share`, true);
GLib.setenv('XDG_CONFIG_HOME', `${home}/.config`, true);
const {Launcher, ROOT, APP_ID, exists, launcherIconName, readJson, stripBattleNetRegistry} = await import('../src/core.js');

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function file(filename, contents = '') {
    GLib.mkdir_with_parents(GLib.path_get_dirname(filename), 0o700);
    GLib.file_set_contents(filename, contents);
}

function text(filename) {
    const [, bytes] = GLib.file_get_contents(filename);
    return new TextDecoder().decode(bytes);
}

async function rejects(operation, expected) {
    try {
        await operation();
    } catch (error) {
        assert(error.message.includes(expected), error.message);
        return;
    }
    throw new Error(`Expected error: ${expected}`);
}

function install(root, editions = ['_retail_', '_forever_']) {
    for (const edition of editions)
        file(`${root}/${edition}/Wow.exe`, `client ${edition}`);
    file(`${root}/Data/data.bin`, 'shared game data');
    return root;
}

let failure = false;
await Promise.resolve().then(async () => {
    assert(GLib.get_home_dir() === home && ROOT.startsWith(home), 'Tests must use isolated user directories');
    const backend = new Launcher();
    const windows = `${temporary}/Windows drive`;
    const windowsGame = install(`${windows}/Games/Blizzard Entertainment/World of Warcraft`,
        ['_retail_', '_classic_', '_forever_']);
    install(`${windows}/Custom library/World of Warcraft`, ['_retail_']);
    const drives = new Launcher();
    const driveCalls = [];
    let mounted = false;
    let mountOptions = 'ro,relatime';
    const driveRun = drives.run.bind(drives);
    drives.findProgram = name => ['lsblk', 'udisksctl', 'findmnt'].includes(name) ? `/usr/bin/${name}` : null;
    drives.run = async argv => {
        driveCalls.push(argv);
        if (argv[0] === 'lsblk')
            return JSON.stringify({blockdevices: [{path: '/dev/test', type: 'disk', children: [
                {path: '/dev/test1', type: 'part', fstype: 'ntfs', label: 'Windows', size: '1T',
                    mountpoints: mounted ? [windows] : [null]},
                {path: '/dev/test2', type: 'part', fstype: 'vfat', mountpoints: [null]},
            ]}]});
        if (argv[0] === 'udisksctl') {
            mounted = true;
            return '';
        }
        if (argv[0] === 'findmnt')
            return mountOptions;
        return driveRun(argv);
    };
    const volumes = await drives.windowsDrives.volumes();
    assert(volumes.length === 1 && volumes[0].mountpoints.length === 0 &&
        !driveCalls.some(argv => argv[0] === 'udisksctl'), 'Volume discovery must not mount disks');
    const windowsVolume = await drives.windowsDrives.mountReadOnly(volumes[0]);
    assert(driveCalls.some(argv => argv.join(' ') === 'udisksctl mount --block-device /dev/test1 --options ro'),
        'Explicit mounting must request read-only access');
    const windowsInstalls = await drives.windowsDrives.findInstalls(windowsVolume);
    assert(windowsInstalls.length === 1 && windowsInstalls[0].root === windowsGame &&
        windowsInstalls[0].clients['wow-classic'], 'Windows scanning must find standard folders and all editions, not scan arbitrary locations');
    await rejects(() => drives.windowsDrives.mountReadOnly(windowsVolume), 'already mounted');
    mounted = false;
    mountOptions = 'rw,relatime';
    await rejects(() => drives.windowsDrives.mountReadOnly(volumes[0]), 'not mounted read-only');
    const externalFolder = `${temporary}/outside-volume`;
    GLib.mkdir_with_parents(externalFolder, 0o700);
    Gio.File.new_for_path(`${windows}/Blizzard`).make_symbolic_link(externalFolder, null);
    await rejects(() => drives.windowsDrives.findInstalls(windowsVolume), 'outside the selected Windows volume');
    Gio.File.new_for_path(`${windows}/Blizzard`).delete(null);
    drives.findProgram = () => null;
    await rejects(() => drives.windowsDrives.volumes(), 'requires lsblk');
    const steam = `${home}/.local/share/Steam`;
    const native = install(`${steam}/steamapps/compatdata/123/pfx/drive_c/Program Files (x86)/World of Warcraft`,
        ['_retail_', '_forever_', '_classic_', '_classic_era_', '_retail_ptr_', '_future_']);
    const extraLibrary = `${temporary}/external-library`;
    const extra = install(`${extraLibrary}/steamapps/compatdata/456/pfx/drive_c/Program Files/World of Warcraft`, ['_retail_']);
    file(`${steam}/steamapps/libraryfolders.vdf`, `"libraryfolders" { "1" { "path" "${extraLibrary}" } }`);
    GLib.mkdir_with_parents(`${home}/.steam`, 0o700);
    Gio.File.new_for_path(`${home}/.steam/steam`).make_symbolic_link(steam, null);
    const faugus = install(`${home}/Faugus/battlenet/drive_c/Program Files (x86)/World of Warcraft`);
    const umu = install(`${home}/Games/umu/umu-default/drive_c/Program Files (x86)/World of Warcraft`, ['_forever_']);
    const flatpak = install(`${home}/.var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps/compatdata/789/pfx/drive_c/Program Files (x86)/World of Warcraft`);
    const detected = await backend.discoverWowInstalls();
    assert(detected.length === 5, 'Discovery must deduplicate physical Steam aliases');
    for (const root of [native, extra, faugus, umu, flatpak])
        assert(detected.some(candidate => candidate.root === root), `Missing launcher install: ${root}`);
    assert(backend.describeWowInstall(`${native}/_retail_`).root === native, 'Edition selection must include shared Data');
    const editions = backend.describeWowInstall(`${native}/_classic_era_`);
    assert(['wow-classic', 'wow-classic_era', 'wow-retail_ptr', 'wow-future'].every(kind => editions.clients[kind]),
        'Discovery must include installed and future editions without downloading games');
    backend.setClients(backend.describeWowInstall(native).clients);

    file(`${native}/_retail_/WTF/Config.wtf`, 'original settings');
    file(`${native}/_retail_/Interface/AddOns/Test/addon.lua`, 'original addon');
    const backup = await backend.backupWowSettings('wow');
    assert(text(`${backup}/WTF/Config.wtf`) === 'original settings', 'Backup must contain settings');
    assert(text(`${backup}/Interface/AddOns/Test/addon.lua`) === 'original addon', 'Backup must contain addons');
    file(`${native}/_retail_/WTF/Config.wtf`, 'new settings');
    file(`${native}/_retail_/Interface/extra.txt`, 'stale file');
    await backend.restoreWowSettings('wow', backup);
    assert(text(`${native}/_retail_/WTF/Config.wtf`) === 'original settings', 'Restore must replace settings');
    assert(!exists(`${native}/_retail_/Interface/extra.txt`), 'Restore must not merge stale settings');
    assert(backend.settingsBackups('wow').length === 2, 'Restore must preserve current settings in another backup');
    file(`${native}/_retail_/WTF/Config.wtf`, 'keep on failure');
    const realRun = backend.run.bind(backend);
    let failRestore = true;
    backend.run = async argv => {
        if (failRestore && argv[0] === 'mv' && argv.at(-2).includes('.lwl-restore-') &&
            argv.at(-2).endsWith('/Interface') && argv.at(-1).endsWith('/_retail_/Interface')) {
            failRestore = false;
            throw new Error('simulated restore failure');
        }
        return realRun(argv);
    };
    await rejects(() => backend.restoreWowSettings('wow', backup), 'simulated restore failure');
    assert(text(`${native}/_retail_/WTF/Config.wtf`) === 'keep on failure', 'Failed restore must roll back settings');
    assert(exists(`${native}/_retail_/Interface/AddOns/Test/addon.lua`), 'Failed restore must roll back addons');
    backend.run = realRun;
    await rejects(() => backend.restoreWowSettings('forever', backup), 'belonging to this client');

    const registry = 'WINE REGISTRY Version 2\n\n' +
        '[Software\\\\Blizzard Entertainment\\\\Battle.net] 1\n"token"="erase"\n\n' +
        '[Software\\\\Blizzard Entertainment\\\\World of Warcraft] 2\n"setting"="keep"\n\n' +
        '[Software\\\\WOW6432Node\\\\Blizzard Entertainment\\\\Battle.net\\\\State] 3\n"x"="erase"\n';
    const cleaned = stripBattleNetRegistry(registry);
    assert(!cleaned.includes('"erase"') && cleaned.includes('"keep"'), 'Reset must isolate Battle.net registry sections');
    const drive = `${backend.prefix}/drive_c`;
    const battle = `${drive}/Program Files (x86)/Battle.net/Battle.net Launcher.exe`;
    file(battle, 'old launcher');
    file(`${backend.prefix}/user.reg`, registry);
    file(`${drive}/ProgramData/Battle.net/Agent/state`, 'agent state');
    file(`${drive}/users/steamuser/AppData/Roaming/Battle.net/settings`, 'login state');
    file(`${drive}/users/steamuser/AppData/Roaming/archon/config.json`, '{}');
    await backend.resetBattleNet();
    assert(!exists(`${drive}/ProgramData/Battle.net`) &&
        !exists(`${drive}/users/steamuser/AppData/Roaming/Battle.net`), 'Reset must remove Agent and user state');
    assert(text(battle) === 'old launcher' && exists(`${native}/Data/data.bin`), 'Reset must preserve launcher and games');
    assert(exists(`${drive}/users/steamuser/AppData/Roaming/archon/config.json`), 'Reset must not affect Archon');
    assert(text(`${backend.prefix}/user.reg`).includes('"keep"'), 'Reset must retain WoW registry state');
    backend.download = async (_url, filename) => file(filename, 'installer');
    backend.ensureUmu = async () => [];
    backend.ensureBattleNetRuntime = async () => {};
    backend.ensureProton = async () => {};
    backend.execute = async () => {
        assert(!exists(battle), 'Reinstall must remove old launcher binaries');
        file(battle, 'fresh launcher');
    };
    await backend.installBattleNet(true);
    assert(text(battle) === 'fresh launcher' && exists(`${native}/Data/data.bin`), 'Reinstall must preserve game files');
    backend.download = async () => { throw new Error('download unavailable'); };
    await rejects(() => backend.installBattleNet(true), 'download unavailable');
    assert(text(battle) === 'fresh launcher', 'Failed download must not destroy the existing launcher');

    const sourceCopy = install(`${temporary}/copy-source`, ['_forever_', '_classic_']);
    file(`${sourceCopy}/_classic_/Interface/AddOns/Test/addon.lua`, 'addon');
    file(`${sourceCopy}/_classic_/WTF/Config.wtf`, 'settings');
    const linkedAddon = `${temporary}/external-addon`;
    file(`${linkedAddon}/addon.lua`, 'external addon');
    const settingsLinks = [
        [`${sourceCopy}/_classic_/Interface/AddOns/SlackHacks`, linkedAddon],
        [`${sourceCopy}/_classic_/Interface/AddOns/Test/linked.lua`, `${linkedAddon}/addon.lua`],
        [`${sourceCopy}/_classic_/WTF/broken`, `${temporary}/missing-settings`],
        [`${sourceCopy}/_forever_/Interface`, linkedAddon],
        [`${sourceCopy}/_forever_/wtf`, linkedAddon],
    ];
    for (const [link, target] of settingsLinks)
        Gio.File.new_for_path(link).make_symbolic_link(target, null);
    file(`${sourceCopy}/_classic_/Interface/AddOns/Test/line\nbreak.lua`, 'newline filename');
    GLib.mkdir_with_parents(`${sourceCopy}/_classic_/WTF/empty`, 0o700);
    const copyRun = backend.run.bind(backend);
    backend.run = async (argv, options) => {
        if (argv[0] === 'cp')
            throw new Error('Cannot read symbolic link Interface/AddOns/SlackHacks');
        return copyRun(argv, options);
    };
    const copyPlan = await backend.copyWowInstall(sourceCopy);
    backend.run = copyRun;
    assert(!GLib.file_test(sourceCopy, GLib.FileTest.IS_SYMLINK) && text(`${sourceCopy}/Data/data.bin`) === 'shared game data' &&
        text(`${copyPlan.destination}/_classic_/Interface/AddOns/Test/addon.lua`) === 'addon',
    'Copy must retain the source and include shared data, editions and addons');
    assert(text(`${copyPlan.destination}/_classic_/WTF/Config.wtf`) === 'settings',
        'Regular WTF settings must still be copied');
    assert(text(`${copyPlan.destination}/_classic_/Interface/AddOns/Test/line\nbreak.lua`) === 'newline filename' &&
        GLib.file_test(`${copyPlan.destination}/_classic_/WTF/empty`, GLib.FileTest.IS_DIR),
    'Streaming copies must preserve unusual filenames and empty directories');
    for (const [link] of settingsLinks) {
        const copied = `${copyPlan.destination}${link.slice(sourceCopy.length)}`;
        assert(!exists(copied) && !GLib.file_test(copied, GLib.FileTest.IS_SYMLINK) &&
            GLib.file_test(link, GLib.FileTest.IS_SYMLINK),
        'Settings links must be omitted without following or changing the source links');
    }
    assert(text(`${linkedAddon}/addon.lua`) === 'external addon',
        'Skipping settings links must not modify their targets');
    assert(backend.clientExe('wow-classic') === `${copyPlan.destination}/_classic_/Wow.exe`, 'Copy must register copied clients');
    await rejects(() => backend.copyWowInstall(sourceCopy), 'Destination already exists');
    await backend.deleteWowFiles('forever', copyPlan.destination);
    assert(exists(`${sourceCopy}/Data/data.bin`), 'Deleting the copy must preserve the Windows source');
    backend.run = async argv => {
        if (argv[0] === 'bash') {
            file(`${argv.at(-1)}/partial`, 'partial copy');
            throw new Error('simulated copy failure');
        }
        return realRun(argv);
    };
    await rejects(() => backend.copyWowInstall(sourceCopy), 'simulated copy failure');
    backend.run = realRun;
    assert(exists(`${sourceCopy}/Data/data.bin`) &&
        !backend.children(`${ROOT}/games`).some(name => name.includes('.staging-')),
    'Interrupted copies must clean their staging directory without modifying the source');
    const findProgram = backend.findProgram.bind(backend);
    const failingFind = `${temporary}/failing-find`;
    file(failingFind, `#!/bin/sh\nif [ "$1" = "." ]; then echo 'simulated listing failure' >&2; exit 1; fi\nexec '${findProgram('find')}' "$@"\n`);
    await realRun(['chmod', '755', failingFind]);
    backend.findProgram = name => name === 'find' ? failingFind : findProgram(name);
    await rejects(() => backend.copyWowInstall(sourceCopy), 'simulated listing failure');
    backend.findProgram = findProgram;
    assert(!exists(`${ROOT}/games/World of Warcraft`) &&
        !backend.children(`${ROOT}/games`).some(name => name.includes('.staging-')),
    'A failed file listing must fail the whole pipeline and clean up the partial copy');
    Gio.File.new_for_path(`${sourceCopy}/Data/linked`).make_symbolic_link(`${temporary}/outside-volume`, null);
    await rejects(() => backend.copyWowInstall(sourceCopy), 'contains symbolic links');
    assert(exists(`${sourceCopy}/Data/data.bin`) && !exists(`${ROOT}/games/World of Warcraft`),
        'Copies with symbolic links must not publish a source-dependent installation');
    Gio.File.new_for_path(`${sourceCopy}/Data/linked`).delete(null);
    const originalSettings = {...backend.settings};
    const shortcutMethod = backend.shortcuts;
    backend.shortcuts = () => { throw new Error('simulated shortcut failure'); };
    await rejects(() => backend.copyWowInstall(sourceCopy), 'simulated shortcut failure');
    backend.shortcuts = shortcutMethod;
    assert(!exists(`${ROOT}/games/World of Warcraft`) && exists(`${sourceCopy}/Data/data.bin`) &&
        JSON.stringify(backend.settings) === JSON.stringify(originalSettings) &&
        JSON.stringify(readJson(`${home}/.config/linux-wow-launcher/settings.json`)) === JSON.stringify(originalSettings),
    'Failed copy registration must restore settings and preserve the source');

    const moved = await backend.moveWowInstall(`${native}/_retail_`);
    assert(GLib.file_test(native, GLib.FileTest.IS_SYMLINK), 'Move must leave a symlink at the old path');
    assert(text(`${moved.destination}/Data/data.bin`) === 'shared game data', 'Move must include shared game data');
    assert(backend.clientExe('wow') === `${moved.destination}/_retail_/Wow.exe`, 'Move must update client selection');
    assert(new Launcher().clientExe('forever') === `${moved.destination}/_forever_/Wow.exe`, 'Both moved clients must persist');
    assert(new Launcher().clientExe('wow-classic_era') === `${moved.destination}/_classic_era_/Wow.exe`,
        'Move must update dynamically discovered editions');
    assert(exists(`${home}/.local/share/applications/${APP_ID}.wow.desktop`), 'Move must refresh direct shortcuts');
    await rejects(() => backend.planWowMove(faugus), 'Destination already exists');
    assert(exists(`${faugus}/Data/data.bin`), 'Destination collision must preserve the source');
    await rejects(() => backend.validateWowRoot(home), 'Refusing');
    await rejects(() => backend.validateWowRoot(backend.prefix), 'Refusing');

    let statCalls = 0;
    backend.run = async argv => argv[0] === 'stat' ? String(++statCalls) : realRun(argv);
    const copied = await backend.moveWowInstall(umu, 'forever');
    assert(GLib.file_test(umu, GLib.FileTest.IS_SYMLINK), 'Cross-filesystem moves must leave the old-path symlink');
    assert(text(`${copied.destination}/Data/data.bin`) === 'shared game data', 'Cross-filesystem copy must retain Data');
    backend.run = realRun;
    await rejects(() => backend.deleteWowFiles('forever', '/wrong-confirmation'), 'Confirm its location again');
    await backend.deleteWowFiles('forever', copied.destination);
    assert(!exists(copied.destination) && exists(`${moved.destination}/Data/data.bin`), 'Delete must target only the confirmed install');
    assert(!exists(`${home}/.local/share/applications/${APP_ID}.forever.desktop`), 'Delete must remove stale shortcuts');

    const failingSource = install(`${temporary}/copy-failure`, ['_forever_']);
    statCalls = 0;
    backend.run = async argv => {
        if (argv[0] === 'stat')
            return String(++statCalls);
        if (argv[0] === 'cp')
            throw new Error('simulated copy failure');
        return realRun(argv);
    };
    await rejects(() => backend.moveWowInstall(failingSource, 'forever'), 'simulated copy failure');
    assert(exists(`${failingSource}/Data/data.bin`), 'Failed migration must retain the original install');
    assert(!exists(`${ROOT}/games/World of Warcraft Forever`), 'Failed copy must not publish an install');
    backend.run = realRun;
    backend.recreateShortcuts();
    assert(exists(`${home}/.local/share/applications/${APP_ID}.desktop`), 'Recreation must restore the main launcher entry');
    assert(exists(`${home}/.local/share/icons/hicolor/scalable/apps/${APP_ID}.svg`), 'Recreation must restore actual artwork');
    const versionedIcon = `${home}/.local/share/icons/hicolor/scalable/apps/${launcherIconName()}.svg`;
    assert(exists(versionedIcon) && text(`${home}/.local/share/applications/${APP_ID}.desktop`).includes(`Icon=${versionedIcon}\n`),
        'Desktop entries must refer to the current artwork by its cache-safe name');
    const artwork = text(versionedIcon);
    GLib.file_set_contents(versionedIcon, 'damaged icon');
    backend.recreateShortcuts();
    assert(text(versionedIcon) === artwork, 'Recreating icons must repair a damaged versioned icon');
    const deleteRoot = await backend.wowInstallRoot('wow');
    await backend.deleteWowFiles('wow', deleteRoot);
    assert(!exists(moved.destination) && exists(backup), 'Deleting games must preserve settings backups');
    assert(!exists(`${home}/.local/share/applications/${APP_ID}.wow.desktop`), 'Deleting games must remove their shortcuts');
    assert(!exists(`${home}/.local/share/applications/${APP_ID}.wow-classic_era.desktop`), 'Deleting games must remove edition shortcuts');
    assert(readJson(`${backup}/manifest.json`).kind === 'wow', 'Backups must remain restorable after deleting games');
    const rollbackSource = install(`${temporary}/rollback-source`, ['_retail_']);
    const setClients = backend.setClients.bind(backend);
    backend.setClients = () => { throw new Error('simulated registration failure'); };
    await rejects(() => backend.moveWowInstall(rollbackSource), 'simulated registration failure');
    assert(text(`${rollbackSource}/Data/data.bin`) === 'shared game data' &&
        !GLib.file_test(rollbackSource, GLib.FileTest.IS_SYMLINK), 'Failed registration must roll back the original directory');
    assert(!exists(`${ROOT}/games/World of Warcraft`), 'Failed registration must not leave a published install');
    backend.setClients = setClients;

    const managedGame = `${ROOT}/games/World of Warcraft/Data/data.bin`;
    const external = `${temporary}/external-game`;
    const sharedRuntime = `${home}/.local/share/umu/steamrt3/runtime`;
    const sharedTool = `${home}/.local/share/umu/compatibilitytools/custom/proton`;
    const config = `${home}/.config/linux-wow-launcher/settings.json`;
    file(managedGame, 'managed');
    file(`${ROOT}/prefix/drive_c/managed`, 'prefix');
    file(`${external}/Data/data.bin`, 'external');
    Gio.File.new_for_path(`${ROOT}/prefix/drive_c/external`).make_symbolic_link(external, null);
    file(`${ROOT}/proton/tool`, 'proton');
    file(`${ROOT}/umu/umu-run`, 'umu');
    file(`${ROOT}/curseforge/CurseForge.AppImage`, 'user-local CurseForge');
    file(`${external}/curseforge`, 'system package fixture');
    file(`${ROOT}/app/src/main.js`, 'app');
    file(`${ROOT}/unrelated`, 'keep');
    file(`${ROOT}/proton.json`, '{}');
    file(config, '{}');
    file(sharedRuntime, 'runtime');
    file(sharedTool, 'shared tool');
    file(backend.bin, 'wrapper');
    backend.recreateShortcuts();
    await backend.uninstall(false, false);
    assert(!exists(`${ROOT}/app`) && !exists(backend.bin), 'App-only uninstall must remove app and command');
    assert(!exists(`${home}/.local/share/applications/${APP_ID}.desktop`) &&
        !exists(`${home}/.local/share/icons/hicolor/scalable/apps/${APP_ID}.svg`) && !exists(versionedIcon),
    'App-only uninstall must remove launcher desktop entries and icon');
    assert(exists(managedGame) && exists(config) && exists(sharedRuntime) && exists(backup),
        'App-only uninstall must retain managed data, settings, backups and shared runtime');
    assert(exists(`${ROOT}/curseforge/CurseForge.AppImage`), 'App-only uninstall must retain user-local CurseForge');

    file(`${ROOT}/app/src/main.js`, 'app');
    file(backend.bin, 'wrapper');
    const mounts = backend.uninstallMounts.bind(backend);
    backend.uninstallMounts = () => [`${ROOT}/prefix/drive_c/mounted`];
    await rejects(() => backend.uninstall(true, false), 'mounted filesystem');
    assert(exists(managedGame) && exists(`${ROOT}/app/src/main.js`),
        'Mount safety checks must finish before deleting any targets');
    backend.uninstallMounts = mounts;
    backend.run = async argv => {
        if (argv[0] === 'rm')
            throw new Error('simulated removal failure');
        return realRun(argv);
    };
    await rejects(() => backend.uninstall(true, false), 'simulated removal failure');
    assert(exists(`${ROOT}/app/src/main.js`) && exists(backend.bin),
        'Failed data removal must leave the app installed for retry');
    backend.run = realRun;
    await backend.uninstall(true, false);
    assert(!exists(managedGame) && !exists(`${ROOT}/prefix`) && !exists(`${ROOT}/proton`) &&
        !exists(`${ROOT}/umu`) && !exists(`${ROOT}/curseforge`) && !exists(backup) && !exists(config),
    'Full uninstall must remove managed games, prefix, tools, backups and settings');
    assert(text(`${external}/Data/data.bin`) === 'external' && exists(`${external}/curseforge`) &&
        exists(sharedRuntime) && exists(`${ROOT}/unrelated`),
        'Full uninstall must preserve external symlink targets, shared runtime and unrelated files');
    file(`${ROOT}/app/src/main.js`, 'app');
    await backend.uninstall(false, true);
    assert(!exists(sharedRuntime) && exists(sharedTool) && exists(`${external}/Data/data.bin`),
        'Separately selected runtime removal must preserve other compatibility tools and external games');
    const customUmu = `${temporary}/custom-umu`;
    GLib.setenv('UMU_FOLDERS_PATH', customUmu, true);
    file(`${customUmu}/umu/steamrt4/runtime`, 'custom runtime');
    file(`${customUmu}/umu/compatibilitytools/tool`, 'custom tool');
    await backend.uninstall(false, true);
    assert(!exists(`${customUmu}/umu/steamrt4/runtime`) && exists(`${customUmu}/umu/compatibilitytools/tool`),
        'Runtime removal must honor UMU_FOLDERS_PATH without deleting shared compatibility tools');
    GLib.unsetenv('UMU_FOLDERS_PATH');
    print('Maintenance and migration tests passed.');
}).catch(error => {
    failure = true;
    logError(error);
}).finally(() => {
    const cleanup = Gio.Subprocess.new(['rm', '-rf', '--', temporary], Gio.SubprocessFlags.NONE);
    cleanup.wait_check(null);
});
if (failure)
    imports.system.exit(1);
