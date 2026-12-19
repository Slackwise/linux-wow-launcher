import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const temporary = GLib.dir_make_tmp('linux-wow-launcher-tests-XXXXXX');
GLib.setenv('XDG_DATA_HOME', `${temporary}/data`, true);
GLib.setenv('XDG_CONFIG_HOME', `${temporary}/config`, true);
const {Launcher, ROOT, APP_ID, exists, selectAsset, desktopQuote, readJson, writeJson,
    isWowTestClient, wowEditionGroup} = await import('../src/core.js');
const {distroById} = await import('../src/distros/index.js');
const {CurseForge} = await import('../src/curseforge.js');

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function throws(operation, expected) {
    try {
        operation();
    } catch (error) {
        assert(error.message.includes(expected), error.message);
        return;
    }
    throw new Error(`Expected error: ${expected}`);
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

function file(filename, contents = '') {
    GLib.mkdir_with_parents(GLib.path_get_dirname(filename), 0o700);
    GLib.file_set_contents(filename, contents);
}

const asset = name => ({
    name, browser_download_url: `https://github.com/test/releases/download/v1/${name}`,
    digest: `sha256:${'a'.repeat(64)}`,
});
let failure = false;
await Promise.resolve().then(async () => {
    for (const manager of ['apt-get', 'pacman', 'dnf']) {
        for (const kind of ['python', '7zip']) {
            const calls = [];
            const confirmations = [];
            let installed = false;
            const expectedPackage = kind === '7zip' ? '7zip' : manager === 'pacman' ? 'python' : 'python3';
            const dependencies = new Launcher(() => {}, async name => {
                confirmations.push(name);
                return true;
            });
            dependencies.distro = () => distroById(manager === 'apt-get' ? 'ubuntu' : manager === 'pacman' ? 'arch' : 'fedora');
            dependencies.findProgram = name => {
                if (name === manager || name === 'pkexec')
                    return `/usr/bin/${name}`;
                if (installed && name === (kind === 'python' ? 'python3' : '7z'))
                    return `/usr/bin/${name}`;
                return null;
            };
            dependencies.run = async argv => {
                calls.push(argv);
                if (argv.includes('install') || argv.includes('-S'))
                    installed = true;
                return '';
            };
            await dependencies.ensureDependency(kind);
            assert(confirmations.join() === expectedPackage, 'Must confirm the distro-specific missing package');
            assert(calls.every(argv => argv[0] === '/usr/bin/pkexec' && argv[1] === `/usr/bin/${manager}`),
                'Only package-manager commands should receive elevated privileges');
            assert(calls.at(-1).at(-1) === expectedPackage, 'Must install only the requested package');
            assert(calls.length === (manager === 'apt-get' ? 2 : 1), 'APT updates indexes only when needed');
            const count = calls.length;
            await dependencies.ensureDependency(kind);
            assert(calls.length === count && confirmations.length === 1, 'Existing dependencies must not reinstall or prompt');
        }
    }
    const declined = new Launcher();
    declined.distro = () => distroById('ubuntu');
    declined.findProgram = name => name === 'apt-get' ? '/usr/bin/apt-get' : null;
    declined.run = () => { throw new Error('Unexpected privileged command'); };
    await rejects(() => declined.ensureDependency('python'), 'Installation cancelled');
    declined.confirmPackages = async () => true;
    await rejects(() => declined.ensureDependency('python'), 'Graphical authorization is unavailable');
    declined.findProgram = name => ['apt-get', 'pkexec'].includes(name) ? `/usr/bin/${name}` : null;
    declined.run = async () => '';
    await rejects(() => declined.ensureDependency('python'), 'is still missing');
    declined.run = async () => { throw new Error('Authorization denied'); };
    await rejects(() => declined.ensureDependency('python'), 'Authorization denied');

    const protonAsset = asset('proton-cachyos-11.0-slr-x86_64.tar.xz');
    assert(selectAsset({tag_name: 'v1', assets: [
        asset('proton-cachyos-11.0-slr-arm64.tar.xz'),
        asset('proton-cachyos-11.0-slr-x86_64_v3.tar.xz'),
        asset('proton-cachyos-11.0-slr-x86_64-llvm.tar.xz'), protonAsset,
    ]}, 'proton') === protonAsset, 'Must select generic x86_64 SLR, not ARM or v3');
    throws(() => selectAsset({assets: [asset('mac.zip')]}, 'archon'), 'found 0');
    throws(() => selectAsset({assets: [{...asset('archon.exe'), digest: null}]}, 'archon'), 'No SHA-256');
    throws(() => selectAsset({assets: [asset('one.exe'), asset('two.exe')]}, 'archon'), 'found 2');
    assert(desktopQuote('/home/a b/50%/launcher').includes('50%%'), 'Desktop percent must be escaped');
    throws(() => desktopQuote('bad\ncommand'), 'newlines');

    const backend = new Launcher();
    const wow = `${temporary}/games with spaces/_retail_/Wow.exe`;
    const forever = `${temporary}/forever/WowClassic.exe`;
    file(wow);
    file(forever);
    backend.setClient('wow', wow);
    backend.setClient('forever', forever);
    assert(new Launcher().clientExe('wow') === wow, 'Client selection must persist');
    const discovery = `${backend.prefix}/drive_c/Program Files (x86)/World of Warcraft/_retail_`;
    assert(Gio.File.new_for_path(discovery).query_info('standard::symlink-target',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target() === GLib.path_get_dirname(wow),
    'Archon default path must point at selected WoW folder');
    const shortcut = `${temporary}/data/applications/${APP_ID}.wow.desktop`;
    assert(exists(shortcut), 'Selecting client must create direct shortcut');
    if (GLib.find_program_in_path('desktop-file-validate'))
        await backend.run(['desktop-file-validate', shortcut]);
    const fakeBin = `${temporary}/bin with spaces/50% $cash`;
    const launched = `${temporary}/desktop-launched`;
    file(fakeBin, `#!/bin/sh\nprintf '%s' "$1" > '${launched}'\n`);
    await backend.run(['chmod', '755', fakeBin]);
    backend.bin = fakeBin;
    backend.shortcuts();
    if (GLib.find_program_in_path('desktop-file-validate'))
        await backend.run(['desktop-file-validate', shortcut]);
    await backend.run(['gio', 'launch', shortcut]);
    for (let attempt = 0; attempt < 20 && !exists(launched); attempt++) {
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
    }
    assert(exists(launched), 'Desktop Exec must handle spaces, percent and dollar characters');
    const [, launchedBytes] = GLib.file_get_contents(launched);
    assert(new TextDecoder().decode(launchedBytes) === '--launch', 'Desktop must invoke the direct launch mode');
    const managedRoot = `${backend.prefix}/drive_c/Program Files (x86)/World of Warcraft`;
    for (const [folder, executable] of [['_Classic_Era_', 'WowClassic.exe'], ['_classic_anniversary_', 'WowClassic.exe'],
        ['_retail_ptr_', 'WowT.exe'], ['_classic_beta_', 'WowClassicB.exe'], ['_future_', 'Wow.exe']])
        file(`${managedRoot}/${folder}/${executable}`);
    const variants = backend.wowVariants();
    for (const kind of ['wow-classic_era', 'wow-classic_anniversary', 'wow-retail_ptr', 'wow-classic_beta', 'wow-future'])
        assert(variants.some(variant => variant.kind === kind), `Must detect ${kind}`);
    assert(wowEditionGroup('wow') === 'retail' && wowEditionGroup('forever') === 'forever' &&
        wowEditionGroup('wow-classic_era') === 'classic' && wowEditionGroup('wow-classic_anniversary') === 'classic' &&
        wowEditionGroup('wow-future') === 'other', 'Production editions must be grouped by product family');
    assert(isWowTestClient('wow-classic_era_ptr2', '/game/WowClassic.exe') &&
        isWowTestClient('wow-retail_beta', '/game/Wow.exe') &&
        isWowTestClient('wow-future', '/game/WowT.exe') &&
        !isWowTestClient('wow-classic_era', '/game/WowClassic.exe'), 'Test clients must be distinguished from production');
    assert(backend.clientExe('wow-classic_era').includes('_Classic_Era_'), 'Edition lookup must preserve directory case');
    const ptrShortcut = `${temporary}/data/applications/${APP_ID}.wow-retail_ptr.desktop`;
    file(ptrShortcut, 'old shortcut');
    backend.shortcuts();
    assert(exists(`${temporary}/data/applications/${APP_ID}.wow-classic_era.desktop`), 'Detected editions need shortcuts');
    assert(!exists(ptrShortcut), 'Previously created PTR shortcuts must be removed when hidden by default');
    const staleLauncher = new Launcher();
    backend.setShowTestClients(true);
    staleLauncher.shortcuts();
    assert(exists(ptrShortcut) && new Launcher().settings.showTestClients === true,
        'Showing test clients must persist and remain visible when an older launcher process refreshes shortcuts');
    backend.setShowTestClients(false);
    assert(!exists(ptrShortcut) && new Launcher().settings.showTestClients === false &&
        backend.clientExe('wow-retail_ptr'), 'Hiding test clients must remove shortcuts without losing the installation');

    const cf = new Launcher();
    cf.distro = () => distroById('arch');
    assert(cf.curseforge.modes().map(mode => mode.id).join() === 'appimage,windows',
        'Non-Ubuntu distros must not offer the Ubuntu package');
    let downloadUrl;
    cf.download = async (url, filename) => {
        downloadUrl = url;
        file(filename, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x41, 0x49, 2, 0]));
    };
    await cf.curseforge.install('appimage');
    assert(downloadUrl.endsWith('/curseforge-latest-linux.AppImage'), 'AppImage must use the official endpoint');
    const cfLaunch = await cf.prepareKind('curseforge-appimage');
    assert(cfLaunch.argv[0].endsWith('CurseForge.AppImage') &&
        cfLaunch.options.env.APPIMAGE_EXTRACT_AND_RUN === '1', 'AppImage must launch natively without FUSE');
    assert(exists(`${temporary}/data/applications/${APP_ID}.curseforge-appimage.desktop`), 'AppImage needs a shortcut');
    cf.download = () => { throw new Error('Already installed must not download'); };
    await cf.curseforge.install('appimage');
    const invalid = new CurseForge(cf, `${temporary}/invalid-cf`);
    cf.download = async (_url, filename) => file(filename, 'not an AppImage');
    await rejects(() => invalid.install('appimage'), 'unexpected format');
    assert(!invalid.executable('appimage'), 'Invalid downloads must not be published');
    const missingWindows = new Launcher();
    missingWindows.prefix = `${temporary}/empty-prefix`;
    delete missingWindows.settings.curseforgeWindows;
    missingWindows.distro = () => distroById('arch');
    let windowsUrl;
    let windowsInstallerRan = false;
    missingWindows.download = async (url, filename) => {
        windowsUrl = url;
        file(filename, 'MZ fixture');
    };
    missingWindows.execute = async () => { windowsInstallerRan = true; };
    await rejects(() => missingWindows.curseforge.install('windows'), 'Use Locate Windows app');
    assert(windowsInstallerRan && windowsUrl.endsWith('/curseforge-latest-win64.exe'),
        'The vendor Windows installer must run through Proton, without pretending missing installations succeeded');
    const windows = `${cf.prefix}/drive_c/users/steamuser/AppData/Local/Programs/CurseForge/CurseForge.exe`;
    file(windows, 'fixture');
    cf.prepareLaunch = async executable => ({argv: ['umu', executable], options: {}});
    assert((await cf.prepareKind('curseforge-windows')).argv[1] === windows, 'Windows CurseForge must use Proton');
    const custom = `${cf.prefix}/drive_c/custom/CurseForge.exe`;
    file(custom);
    cf.setCurseforgeWindows(custom);
    assert(new Launcher().curseforge.executable('windows') === custom, 'Manual Windows selection must persist');
    throws(() => cf.setCurseforgeWindows(wow), 'inside the launcher Wine prefix');
    const ubuntu = distroById('ubuntu');
    const calls = [];
    const packageLauncher = {
        findProgram: name => `/usr/bin/${name}`,
        report: () => {},
        run: async argv => {
            calls.push(argv);
            return argv.at(-1) === 'Package' ? 'curseforge\n' : argv.at(-1) === 'Architecture' ? 'amd64\n' : '';
        },
    };
    await ubuntu.installCurseforge(packageLauncher, ['/usr/bin/pkexec'], '/tmp/fixture.deb');
    assert(calls.at(-1).join(' ') === '/usr/bin/pkexec /usr/bin/apt-get install -y --no-install-recommends /tmp/fixture.deb',
        'Only the validated package installation should use authorization');
    packageLauncher.run = async () => 'wrong-package';
    await rejects(() => ubuntu.installCurseforge(packageLauncher, ['/usr/bin/pkexec'], '/tmp/fixture.deb'), 'not the expected');
    throws(() => backend.setClient('wow', '/missing.exe'), 'existing Windows');
    const badLink = `${backend.prefix}/drive_c/Program Files (x86)/World of Warcraft/_forever_`;
    Gio.File.new_for_path(badLink).delete(null);
    GLib.mkdir_with_parents(badLink, 0o700);
    const another = `${temporary}/other/Wow.exe`;
    file(another);
    throws(() => backend.setClient('forever', another), 'Will not replace');
    assert(backend.settings.forever === forever, 'Failed selection must not change saved settings');
    throws(() => backend.setClients({wow: another, forever: another}), 'Will not replace');
    assert(Gio.File.new_for_path(discovery).query_info('standard::symlink-target',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target() === GLib.path_get_dirname(wow),
    'A conflicting second client must not change the first discovery link');

    const battle = `${backend.prefix}/drive_c/Program Files (x86)/Battle.net/Battle.net.123/Battle.net.exe`;
    file(battle);
    assert(backend.battleNetExe() === battle, 'Versioned Battle.net layout must be found');
    backend.download = () => { throw new Error('Unexpected download'); };
    await backend.installBattleNet();
    assert(exists(`${temporary}/data/applications/${APP_ID}.battlenet.desktop`), 'Existing install needs shortcut');

    const proton = `${ROOT}/fixture-proton`;
    file(`${proton}/proton`);
    backend.proton = {version: 'v1', directory: proton};
    backend.release = () => { throw new Error('Unexpected network'); };
    await backend.ensureProton();
    backend.ensureUmu = async () => ['/fixture/umu-run'];
    const prepared = await backend.prepareLaunch(wow);
    assert(prepared.argv.length === 2 && prepared.argv[1] === wow, 'Paths with spaces must be one argv entry');
    assert(prepared.options.env.WINEPREFIX === backend.prefix &&
        prepared.options.env.PROTONPATH === proton, 'UMU must use managed prefix and chosen Proton');
    await rejects(() => backend.prepareLaunch('/not-installed.exe'), 'Executable not found');
    await rejects(() => backend.run(['sh', '-c', 'echo diagnostic; exit 7']), 'diagnostic');

    const checksumBackend = new Launcher();
    checksumBackend.download = async (_url, filename) => file(filename, 'wrong bytes');
    await rejects(() => checksumBackend.downloadAsset(protonAsset, `${temporary}/bad.tar.xz`), 'Checksum mismatch');
    const original = checksumBackend.proton;
    checksumBackend.release = async () => ({tag_name: 'v2', assets: [protonAsset]});
    await rejects(() => checksumBackend.ensureProton(true), 'Checksum mismatch');
    assert(checksumBackend.proton === original, 'Failed update must preserve Proton selection');

    const fixture = `${temporary}/proton-archive/tool`;
    file(`${fixture}/proton`, '#!/usr/bin/env python3\n');
    const archive = `${temporary}/fixture.tar.xz`;
    await backend.run(['tar', '-cJf', archive, '-C', GLib.path_get_dirname(fixture), 'tool']);
    const digest = (await backend.run(['sha256sum', archive])).split(/\s/)[0];
    const update = new Launcher();
    update.release = async () => ({tag_name: 'fixture-v1', assets: [{...protonAsset, digest: `sha256:${digest}`} ]});
    update.download = async (_url, filename) => {
        Gio.File.new_for_path(archive).copy(Gio.File.new_for_path(filename), Gio.FileCopyFlags.NONE, null, null);
    };
    await update.ensureProton(true);

    {
        const umuFixture = `${temporary}/umu-archive/umu`;
        file(`${umuFixture}/umu-run`, '#!/usr/bin/env python3\n');
        const umuArchive = `${temporary}/umu-fixture.tar`;
        await backend.run(['tar', '-cf', umuArchive, '-C', GLib.path_get_dirname(umuFixture), 'umu']);
        const umuDigest = (await backend.run(['sha256sum', umuArchive])).split(/\s/)[0];
        const portable = new Launcher();
        portable.findProgram = name => name === 'umu-run' ? null : GLib.find_program_in_path(name);
        const umuRelease = {tag_name: 'umu-fixture', assets: [{
            ...asset('umu-launcher-fixture-zipapp.tar'), digest: `sha256:${umuDigest}`,
        }]};
        portable.release = async () => umuRelease;
        portable.download = async (_url, filename) => {
            Gio.File.new_for_path(umuArchive).copy(Gio.File.new_for_path(filename), Gio.FileCopyFlags.NONE, null, null);
        };
        file(`${ROOT}/umu/unexpected`, 'keep');
        await rejects(() => portable.checkUmuUpdate(), 'directory is incomplete');
        await rejects(() => portable.ensureUmu(), 'directory is incomplete');
        assert(exists(`${ROOT}/umu/unexpected`), 'An incomplete UMU directory must not be overwritten');
        Gio.File.new_for_path(`${ROOT}/umu/unexpected`).delete(null);
        Gio.File.new_for_path(`${ROOT}/umu`).delete(null);
        const command = await portable.ensureUmu();
        assert(command[0] === 'python3' && exists(command[1]), 'Portable UMU must install without a build');
        assert(readJson(`${ROOT}/umu/.launcher-release.json`).version === 'umu-fixture', 'UMU release must be recorded with the installed files');
        assert(!(await portable.checkUmuUpdate()).updateAvailable, 'Installed UMU version must be compared with the release');
        portable.download = () => { throw new Error('Unexpected duplicate UMU download'); };
        await portable.ensureUmu();
        const newer = {...umuRelease, tag_name: 'umu-new'};
        portable.release = async () => newer;
        assert((await portable.checkUmuUpdate()).updateAvailable, 'New UMU version must offer an update');
        portable.release = async () => ({...newer, tag_name: ''});
        await rejects(() => portable.checkUmuUpdate(), 'no version tag');
        portable.release = async () => newer;
        await rejects(() => portable.ensureUmu(true, newer), 'Unexpected duplicate UMU download');
        assert(readJson(`${ROOT}/umu/.launcher-release.json`).version === 'umu-fixture' && exists(command[1]),
            'Failed UMU download must preserve the previous installation');
        portable.download = async (_url, filename) => {
            Gio.File.new_for_path(umuArchive).copy(Gio.File.new_for_path(filename), Gio.FileCopyFlags.NONE, null, null);
        };
        await portable.ensureUmu(true, newer);
        assert(readJson(`${ROOT}/umu/.launcher-release.json`).version === 'umu-new', 'UMU update must replace the version and files');
        Gio.File.new_for_path(`${ROOT}/umu/.launcher-release.json`).delete(null);
        assert((await portable.checkUmuUpdate()).updateAvailable, 'Legacy installs without a version must offer an update');
        portable.findProgram = name => name === 'umu-run' ? '/usr/bin/umu-run' : GLib.find_program_in_path(name);
        portable.release = () => { throw new Error('System UMU must not require a GitHub check'); };
        assert((await portable.checkUmuUpdate()).source === 'system', 'System UMU must be managed externally');
        await rejects(() => portable.ensureUmu(true, newer), 'package manager');
        assert(!portable.children(ROOT).some(name => name.startsWith('.umu-staging-')), 'UMU staging must be cleaned up');
        assert(!portable.children(ROOT).some(name => name.startsWith('.umu-backup-')), 'Successful UMU updates must remove backups');
    }
    assert(exists(`${update.proton.directory}/proton`), 'Verified archive must install a usable tool');
    assert(readJson(`${ROOT}/proton.json`).version === 'fixture-v1', 'Successful Proton update must persist');
    update.download = () => { throw new Error('Unexpected duplicate download'); };
    await update.ensureProton(true);

    const config = `${temporary}/malformed.json`;
    file(config, '{');
    throws(() => readJson(config), 'JSON');
    writeJson(config, {ok: true});
    assert(readJson(config).ok, 'Settings must survive serialization');
    print('Backend tests passed.');
}).catch(error => {
    failure = true;
    logError(error);
}).finally(() => {
    const cleanup = Gio.Subprocess.new(['rm', '-rf', '--', temporary], Gio.SubprocessFlags.NONE);
    cleanup.wait_check(null);
});
if (failure)
    imports.system.exit(1);
