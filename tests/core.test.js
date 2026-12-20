import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

const temporary = GLib.dir_make_tmp('linux-wow-launcher-tests-XXXXXX');
GLib.setenv('XDG_DATA_HOME', `${temporary}/data`, true);
GLib.setenv('XDG_CONFIG_HOME', `${temporary}/config`, true);
const {Launcher, ROOT, APP_ID, exists, installLauncherDesktop, selectAsset, desktopQuote, readJson, writeJson,
    battleNetGameCode, isWowTestClient, wowEditionGroup} = await import('../src/core.js');
const {distroById} = await import('../src/distros/index.js');
const {CurseForge} = await import('../src/curseforge.js');
const {decodeWindowsIcon, extractWindowsIcon} = await import('../src/windows-icons.js');
const {appendLauncherLog, exportDiagnostics, readLog, logDirectory} = await import('../src/diagnostics.js');
const {missingRuntimePackages, validateAptRuntimePlan} = await import('../src/battlenet-runtime.js');
const {GameProcesses} = await import('../src/game-processes.js');
const {mergeBattleNetProductDatabases} = await import('../src/battlenet-registration.js');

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

function bytes(...values) {
    const size = values.reduce((total, value) => total + value.length, 0);
    const result = new Uint8Array(size);
    let offset = 0;
    for (const value of values) {
        result.set(value, offset);
        offset += value.length;
    }
    return result;
}

function protobufVarint(value) {
    const encoded = [];
    while (value > 0x7f) {
        encoded.push((value & 0x7f) | 0x80);
        value = Math.floor(value / 128);
    }
    encoded.push(value);
    return new Uint8Array(encoded);
}

function protobufBytes(number, value) {
    return bytes(protobufVarint(number * 8 + 2), protobufVarint(value.length), value);
}

function protobufString(number, value) {
    return protobufBytes(number, new TextEncoder().encode(value));
}

function productRecord(product, folder, installPath = 'D:/WoW') {
    const settings = bytes(protobufString(1, installPath), protobufString(13, folder));
    return bytes(protobufString(1, product), protobufString(2, product),
        protobufBytes(3, settings), protobufString(6, 'wow'));
}

function productDatabase(...records) {
    return bytes(...records.map(record => protobufBytes(1, record)));
}

function databaseProductCodes(database) {
    const readVarint = (value, start) => {
        let result = 0;
        let shift = 0;
        let offset = start;
        while (offset < value.length) {
            const byte = value[offset++];
            result |= (byte & 0x7f) << shift;
            if (!(byte & 0x80))
                return [result, offset];
            shift += 7;
        }
        throw new Error('Invalid test database.');
    };
    const readFields = value => {
        const fields = [];
        let offset = 0;
        while (offset < value.length) {
            const [tag, afterTag] = readVarint(value, offset);
            offset = afterTag;
            if ((tag & 7) !== 2)
                throw new Error('Invalid test database field.');
            const [length, afterLength] = readVarint(value, offset);
            offset = afterLength;
            fields.push({number: tag >> 3, value: value.slice(offset, offset + length)});
            offset += length;
        }
        return fields;
    };
    return readFields(database).filter(field => field.number === 1)
        .map(field => new TextDecoder().decode(readFields(field.value).find(inner => inner.number === 2).value));
}

function iconExecutable(color, is64 = false) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 4, 4);
    pixbuf.fill(color);
    const [, png] = pixbuf.save_to_bufferv('png', [], []);
    const bytes = new Uint8Array(0x800);
    const data = new DataView(bytes.buffer);
    const u16 = (offset, value) => data.setUint16(offset, value, true);
    const u32 = (offset, value) => data.setUint32(offset, value, true);
    u16(0, 0x5a4d);
    u32(60, 0x80);
    u32(0x80, 0x4550);
    u16(0x86, 1);
    const optionalSize = is64 ? 240 : 224;
    u16(0x94, optionalSize);
    const optional = 0x98;
    const directories = is64 ? 112 : 96;
    u16(optional, is64 ? 0x20b : 0x10b);
    u32(optional + directories - 4, 16);
    u32(optional + directories + 16, 0x1000);
    u32(optional + directories + 20, 0x400);
    const section = optional + optionalSize;
    u32(section + 12, 0x1000);
    u32(section + 16, 0x400);
    u32(section + 20, 0x400);
    const base = 0x400;
    const dir = (offset, id, target) => {
        u16(base + offset + 14, 1);
        u32(base + offset + 16, id);
        u32(base + offset + 20, target);
    };
    u16(base + 14, 2);
    u32(base + 16, 3);
    u32(base + 20, 0x80000020);
    u32(base + 24, 14);
    u32(base + 28, 0x80000060);
    dir(0x20, 1, 0x80000038);
    dir(0x38, 1033, 0x50);
    u32(base + 0x50, 0x10c0);
    u32(base + 0x54, png.length);
    dir(0x60, 1, 0x80000078);
    dir(0x78, 1033, 0x90);
    u32(base + 0x90, 0x10a0);
    u32(base + 0x94, 20);
    u16(base + 0xa2, 1);
    u16(base + 0xa4, 1);
    bytes[base + 0xa6] = 4;
    bytes[base + 0xa7] = 4;
    u16(base + 0xaa, 1);
    u16(base + 0xac, 32);
    u32(base + 0xae, png.length);
    u16(base + 0xb2, 1);
    bytes.set(png, base + 0xc0);
    return bytes;
}

const asset = name => ({
    name, browser_download_url: `https://github.com/test/releases/download/v1/${name}`,
    digest: `sha256:${'a'.repeat(64)}`,
});
let failure = false;
await Promise.resolve().then(async () => {
    for (const is64 of [false, true]) {
        const executable = `${temporary}/icon-${is64}.exe`;
        file(executable, iconExecutable(0xff0000ff, is64));
        const icon = extractWindowsIcon(executable);
        assert(decodeWindowsIcon(icon).get_width() === 4, 'PNG icon resources must decode from 32- and 64-bit executables');
        const invalid = icon.slice();
        new DataView(invalid.buffer).setUint32(18, invalid.length + 1, true);
        throws(() => decodeWindowsIcon(invalid), 'bounds');
    }
    const bitmapIcon = new Uint8Array(22 + 40 + 4 * 4 * 4 + 4 * 4);
    const bitmap = new DataView(bitmapIcon.buffer);
    bitmap.setUint16(2, 1, true);
    bitmap.setUint16(4, 1, true);
    bitmapIcon[6] = 4;
    bitmapIcon[7] = 4;
    bitmap.setUint16(10, 1, true);
    bitmap.setUint16(12, 32, true);
    bitmap.setUint32(14, bitmapIcon.length - 22, true);
    bitmap.setUint32(18, 22, true);
    bitmap.setUint32(22, 40, true);
    bitmap.setUint32(26, 4, true);
    bitmap.setUint32(30, 8, true);
    bitmap.setUint16(34, 1, true);
    bitmap.setUint16(36, 32, true);
    assert(decodeWindowsIcon(bitmapIcon).get_width() === 4, 'Bitmap icon resources must continue to decode');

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

    const runtimeFixtures = [
        {id: 'ubuntu', output: 'libc6:amd64\tinstalled\t2.43\nlibvulkan1:amd64\tinstalled\t1.4\nlibnvidia-gl-620:amd64\tinstalled\t620.1\nmesa-vulkan-drivers:amd64\tinstalled\t26.2\n',
            missing: ['libc6:i386', 'libvulkan1:i386', 'libnvidia-gl-620:i386']},
        {id: 'arch', output: 'glibc 2.43-1\nvulkan-icd-loader 1.4-1\nvulkan-radeon 26.2-1\n',
            missing: ['lib32-glibc', 'lib32-vulkan-icd-loader', 'lib32-vulkan-radeon']},
        {id: 'fedora', output: 'glibc\t0:2.43-1\tx86_64\nvulkan-loader\t0:1.4-1\tx86_64\nmesa-vulkan-drivers\t0:26.2-1\tx86_64\n',
            missing: ['glibc.i686', 'vulkan-loader.i686', 'mesa-vulkan-drivers.i686']},
    ];
    for (const fixture of runtimeFixtures) {
        const distro = {...distroById(fixture.id), isImmutable: () => false};
        const commands = [];
        let complete = false;
        const runtime = new Launcher(() => {}, async (_packages, detail) => {
            assert(detail.includes('32-bit'), 'Runtime confirmation must explain why system libraries are needed');
            return true;
        });
        runtime.findProgram = name => `/usr/bin/${name}`;
        runtime.distro = () => distro;
        runtime.run = async argv => {
            commands.push(argv);
            if (argv[0] === 'dpkg' && argv.includes('--print-foreign-architectures'))
                return complete ? 'i386\n' : '';
            if (argv.includes('-Sp'))
                return fixture.missing.map(name => `${name} 26.2-1`).join('\n');
            if (argv[0] === 'dpkg-query' || argv[0] === 'pacman' || argv[0] === 'rpm') {
                return fixture.output + (complete ? fixture.missing.map(name =>
                    fixture.id === 'ubuntu' ? `${name}\tinstalled\t${name.startsWith('libnvidia-gl-') ? '620.1' : '1'}\n` :
                        fixture.id === 'arch' ? `${name} 26.2-1\n` :
                            `${name.replace(/\.i686$/, '')}\t0:1-1\ti686\n`).join('') : '');
            }
            if (argv.includes('--simulate'))
                return '0 upgraded, 3 newly installed, 0 to remove and 0 not upgraded.\n';
            if (argv.includes('install') || argv.includes('-S'))
                complete = true;
            return '';
        };
        const plan = await distro.checkBattleNetRuntime(runtime);
        assert(plan.packages.join() === fixture.missing.join(), `${fixture.id} must select only the matching 32-bit runtime`);
        if (fixture.id === 'ubuntu')
            assert(plan.specs.includes('libnvidia-gl-620:i386=620.1') && plan.enableI386,
                'Ubuntu must pin NVIDIA to its installed version and request i386 support');
        await runtime.ensureBattleNetRuntime();
        assert(complete && commands.some(argv => argv[0] === '/usr/bin/pkexec'),
            'Runtime changes must use system authorization');
        commands.length = 0;
        await runtime.ensureBattleNetRuntime();
        assert(!commands.some(argv => argv[0] === '/usr/bin/pkexec'), 'A complete runtime must not reinstall or request authorization');
        complete = false;
        commands.length = 0;
        runtime.confirmPackages = async () => false;
        await rejects(() => runtime.ensureBattleNetRuntime(), 'Installation cancelled');
        assert(!commands.some(argv => argv[0] === '/usr/bin/pkexec'), 'Cancellation must not change the system');
        runtime.confirmPackages = async () => true;
        runtime.findProgram = name => ['pkexec', 'sudo'].includes(name) ? null : `/usr/bin/${name}`;
        await rejects(() => runtime.ensureBattleNetRuntime(), 'Graphical authorization is unavailable');
        runtime.findProgram = name => `/usr/bin/${name}`;
        distro.installBattleNetRuntime = async () => {};
        await rejects(() => runtime.ensureBattleNetRuntime(), 'runtime setup is incomplete');
        distro.installBattleNetRuntime = async () => { throw new Error('Runtime authorization denied'); };
        await rejects(() => runtime.ensureBattleNetRuntime(), 'Runtime authorization denied');
        if (fixture.id === 'fedora') {
            distro.isImmutable = () => true;
            await rejects(() => distro.checkBattleNetRuntime(runtime), 'Fedora Atomic');
            complete = true;
            assert(!(await distro.checkBattleNetRuntime(runtime)).packages.length,
                'A manually configured Fedora Atomic runtime must still work');
        }
    }
    throws(() => missingRuntimePackages([], ['loader'], []), 'No supported packaged graphics driver');
    validateAptRuntimePlan('0 upgraded, 2 newly installed, 0 to remove and 0 not upgraded.\nInst libc6:i386 (2.43 Ubuntu)\n');
    throws(() => validateAptRuntimePlan('Remv nvidia-driver-620\n'), 'remove or upgrade');
    throws(() => validateAptRuntimePlan('Inst libnvidia-gl-620 [620.1] (620.2 Ubuntu)\n'), 'remove or upgrade');
    throws(() => validateAptRuntimePlan('unrecognized output'), 'Could not verify');
    const unsafeArch = new Launcher();
    unsafeArch.findProgram = name => `/usr/bin/${name}`;
    unsafeArch.run = async () => 'lib32-nvidia-utils 621.1-1\n';
    await rejects(() => distroById('arch').installBattleNetRuntime(unsafeArch, ['/usr/bin/pkexec'],
        {packages: ['lib32-nvidia-utils'], installed: [{name: 'nvidia-utils', version: '620.1-1'}]}), 'does not match');
    unsafeArch.run = async () => 'glibc 2.44-1\nlib32-glibc 2.44-1\n';
    await rejects(() => distroById('arch').installBattleNetRuntime(unsafeArch, ['/usr/bin/pkexec'],
        {packages: ['lib32-glibc'], installed: [{name: 'glibc', version: '2.43-1'}]}), 'updating existing');
    const fedoraNvidia = {...distroById('fedora'), isImmutable: () => false};
    const nvidiaRuntime = new Launcher();
    nvidiaRuntime.run = async () => 'xorg-x11-drv-nvidia-libs\t0:620.1-1\tx86_64\nmesa-vulkan-drivers\t0:26.2-1\tx86_64\n';
    const nvidiaPlan = await fedoraNvidia.checkBattleNetRuntime(nvidiaRuntime);
    assert(nvidiaPlan.specs.includes('xorg-x11-drv-nvidia-libs-0:620.1-1.i686') &&
        !nvidiaPlan.packages.includes('mesa-vulkan-drivers.i686'),
    'Fedora must pin the installed NVIDIA version without requesting redundant Mesa drivers');
    let runtimeChecks = 0;
    const runtimeLaunch = new Launcher();
    runtimeLaunch.ensureBattleNetRuntime = async () => { runtimeChecks++; };
    runtimeLaunch.executable = () => '/fixture/Battle.net.exe';
    runtimeLaunch.prepareLaunch = async executable => ({argv: [executable], options: {}});
    await runtimeLaunch.prepareKind('battlenet');
    assert(runtimeChecks === 1, 'Direct Battle.net launch must check the runtime');
    runtimeLaunch.executable = () => null;
    runtimeLaunch.prepareLaunch = Launcher.prototype.prepareLaunch;
    await rejects(() => runtimeLaunch.prepareKind('battlenet'), 'Executable not found');
    assert(runtimeChecks === 1, 'A missing Battle.net executable must not trigger system package setup');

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
    file(wow, iconExecutable(0xff0000ff));
    file(forever, iconExecutable(0x00ff00ff, true));
    const proc = `${temporary}/proc`;
    const processes = new GameProcesses(proc);
    GLib.mkdir_with_parents(`${backend.prefix}/dosdevices`, 0o700);
    Gio.File.new_for_path(`${backend.prefix}/dosdevices/z:`).make_symbolic_link('/', null);
    const processFixture = (pid, executable, cwd, startTime = '100', state = 'S') => {
        const fields = Array(20).fill('0');
        fields[0] = state;
        fields[19] = startTime;
        file(`${proc}/${pid}/cmdline`, `${executable}\0`);
        file(`${proc}/${pid}/environ`, `WINEPREFIX=${backend.prefix}\0`);
        file(`${proc}/${pid}/stat`, `${pid} (Wow.exe) ${fields.join(' ')}\n`);
        const link = Gio.File.new_for_path(`${proc}/${pid}/cwd`);
        if (!GLib.file_test(link.get_path(), GLib.FileTest.IS_SYMLINK))
            link.make_symbolic_link(cwd, null);
    };
    processFixture(101, `Z:${wow.replace(/\//g, '\\')}`, GLib.path_get_dirname(wow));
    processFixture(102, 'WowClassic.exe', GLib.path_get_dirname(forever));
    processFixture(103, `${temporary}/other/Wow.exe`, temporary);
    GLib.mkdir_with_parents(`${temporary}/other`, 0o700);
    processFixture(104, wow, GLib.path_get_dirname(wow), '100', 'Z');
    const gameExecutables = new Map([['wow', wow], ['forever', forever]]);
    const detectedGames = processes.scan(gameExecutables);
    assert(detectedGames.get('wow')?.map(process => process.pid).join() === '101' &&
        detectedGames.get('forever')?.map(process => process.pid).join() === '102',
    'Detection must match the game directory and Wine path, not just Wow.exe names or zombie processes');
    assert(processes.scanPrefix(backend.prefix).map(process => process.pid).join() === '101,102,103',
        'Battle.net registry changes must wait until every process in the selected Wine prefix exits');
    processFixture(106, 'C:\\ProgramData\\Battle.net\\Agent.exe', temporary);
    assert(processes.scanPrefix(backend.prefix, new Set(['agent.exe'])).map(process => process.pid).join() === '106',
        'The targeted Battle.net guard must detect Agent processes without scanning unrelated environments');
    const drive = `${backend.prefix}/drive_c`;
    GLib.mkdir_with_parents(`${drive}/ProgramData/Battle.net/Agent/Agent.1`, 0o700);
    GLib.mkdir_with_parents(`${drive}/Program Files (x86)/Battle.net`, 0o700);
    GLib.mkdir_with_parents(`${drive}/Other`, 0o700);
    Gio.File.new_for_path(`${backend.prefix}/dosdevices/c:`).make_symbolic_link('../drive_c', null);
    Gio.File.new_for_path(`${backend.prefix}/pfx`).make_symbolic_link('.', null);
    processFixture(107, 'C:\\ProgramData\\Battle.net\\Agent\\Agent.1\\Agent.exe', temporary);
    processFixture(108, 'C:\\Program Files (x86)\\Battle.net\\Battle.net.exe', temporary);
    processFixture(109, 'C:\\Other\\Agent.exe', temporary);
    file(`${proc}/107/environ`, `WINEPREFIX=${backend.prefix}/pfx/\0`);
    backend.gameProcesses = processes;
    const detectedBattleNet = backend.runningBattleNet();
    assert(detectedBattleNet.map(process => process.pid).join() === '107,108',
        'Battle.net detection must follow the UMU pfx alias and exclude unrelated Agent.exe processes');
    const battleStops = [];
    backend.run = async argv => battleStops.push(argv);
    processFixture(107, 'C:\\ProgramData\\Battle.net\\Agent\\Agent.1\\Agent.exe', temporary, '200');
    await backend.stopBattleNet(detectedBattleNet);
    assert(battleStops.length === 1 && battleStops[0].join(' ') === 'kill -KILL 108',
        'Force stopping Battle.net must recheck process identity and never stop a reused PID');
    backend.run = Launcher.prototype.run;
    const stopped = [];
    await processes.stop(wow, detectedGames.get('wow'), async argv => stopped.push(argv));
    assert(stopped.length === 1 && stopped[0].join(' ') === 'kill -KILL 101',
        'Force stop must target only the detected selected game PID');
    processFixture(101, wow, GLib.path_get_dirname(wow), '200');
    assert(await processes.stop(wow, detectedGames.get('wow'), async argv => stopped.push(argv)) === 0 &&
        stopped.length === 1, 'Reused PIDs must not be killed');
    const externalPrefix = `${temporary}/external-prefix`;
    GLib.mkdir_with_parents(`${externalPrefix}/dosdevices`, 0o700);
    Gio.File.new_for_path(`${externalPrefix}/dosdevices/c:`).make_symbolic_link(`${temporary}/games with spaces`, null);
    processFixture(105, 'C:\\_retail_\\Wow.exe', temporary);
    file(`${proc}/105/environ`, `WINEPREFIX=${externalPrefix}\0`);
    assert(processes.scan(gameExecutables).get('wow')?.some(process => process.pid === 105),
        'Games launched by another Wine prefix must use that process drive mappings');
    const appImage = `${temporary}/CurseForge.AppImage`;
    const otherAppImage = `${temporary}/other.AppImage`;
    file(appImage);
    file(otherAppImage);
    processFixture(110, '/tmp/appimage/curseforge', temporary);
    processFixture(111, '/tmp/appimage/curseforge', temporary);
    processFixture(112, '/tmp/appimage/curseforge', temporary, '100', 'Z');
    processFixture(113, '/tmp/game/Wow.exe', temporary);
    file(`${proc}/110/environ`, `APPIMAGE=${appImage}\0`);
    file(`${proc}/111/environ`, `APPIMAGE=${otherAppImage}\0`);
    file(`${proc}/112/environ`, `APPIMAGE=${appImage}\0`);
    file(`${proc}/113/environ`, `APPIMAGE=${appImage}\0`);
    const appImageNames = new Set(['curseforge', 'curseforge.appimage']);
    const appImageProcesses = processes.scanAppImage(appImage, appImageNames);
    assert(appImageProcesses.map(process => process.pid).join() === '110',
        'AppImage detection must match the installed image and exclude other images and zombies');
    const appImageStops = [];
    processFixture(110, '/tmp/appimage/curseforge', temporary, '200');
    file(`${proc}/110/environ`, `APPIMAGE=${appImage}\0`);
    assert(await processes.stopAppImage(appImage, appImageNames, appImageProcesses, async argv => appImageStops.push(argv)) === 0,
        'AppImage force stop must not kill a reused PID');
    const currentAppImage = processes.scanAppImage(appImage, appImageNames);
    await processes.stopAppImage(appImage, appImageNames, currentAppImage, async argv => appImageStops.push(argv));
    assert(appImageStops.length === 1 && appImageStops[0].join(' ') === 'kill -KILL 110',
        'AppImage force stop must target only matching processes');
    throws(() => processes.inspect(0, new Set(['wow.exe'])), 'Invalid game process ID');
    processes.uid = -1;
    assert(!processes.scan(gameExecutables).size, 'Other users game processes must not be detected or stopped');

    const guided = new Launcher();
    let selected = wow;
    let battleNetInstalled = false;
    let installs = 0;
    let opened = 0;
    guided.clientExe = () => selected;
    guided.battleNetExe = () => battleNetInstalled ? '/fixture/Battle.net.exe' : null;
    guided.installBattleNet = async () => { installs++; battleNetInstalled = true; };
    const setupActions = {
        choose: async () => { throw new Error('Unexpected setup prompt'); },
        locate: async () => { selected = wow; },
        confirmBattleNet: async () => false,
        openBattleNet: async () => { opened++; },
    };
    assert(await guided.ensureGameForLaunch('wow', setupActions), 'Existing games must launch without installing Battle.net');
    selected = null;
    setupActions.choose = async () => null;
    assert(!await guided.ensureGameForLaunch('wow', setupActions) && !installs && !opened,
        'Cancelling missing-game setup must not install or launch anything');
    setupActions.choose = async () => 'locate';
    assert(await guided.ensureGameForLaunch('wow', setupActions) && !installs,
        'Finding an existing game must continue the requested launch');
    selected = null;
    setupActions.choose = async () => 'install';
    assert(!await guided.ensureGameForLaunch('forever', setupActions) && !installs && !opened,
        'Battle.net installation requires explicit confirmation');
    setupActions.confirmBattleNet = async () => true;
    assert(!await guided.ensureGameForLaunch('forever', setupActions) && installs === 1 && opened === 1,
        'Confirmed missing-game installation must install Battle.net and open it for game setup');
    setupActions.confirmBattleNet = async () => { throw new Error('Unexpected Battle.net installation prompt'); };
    await guided.ensureGameForLaunch('forever', setupActions);
    assert(installs === 1 && opened === 2, 'Existing Battle.net must not be reinstalled for missing games');
    battleNetInstalled = false;
    setupActions.confirmBattleNet = async () => true;
    guided.installBattleNet = async () => { throw new Error('simulated Battle.net install failure'); };
    await rejects(() => guided.ensureGameForLaunch('forever', setupActions), 'simulated Battle.net install failure');
    assert(opened === 2, 'Failed prerequisite installation must not launch Battle.net or the game');
    backend.setClient('wow', wow);
    backend.setClient('forever', forever);
    assert(new Launcher().clientExe('wow') === wow, 'Client selection must persist');
    const discovery = `${backend.prefix}/drive_c/Program Files (x86)/World of Warcraft/_retail_`;
    assert(Gio.File.new_for_path(discovery).query_info('standard::symlink-target',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target() === GLib.path_get_dirname(wow),
    'Archon default path must point at selected WoW folder');
    const shared = new Launcher();
    shared.prefix = `${temporary}/shared-prefix`;
    const sharedRoot = `${temporary}/shared-install`;
    const sharedRetail = `${sharedRoot}/_retail_`;
    const sharedForever = `${sharedRoot}/_forever_`;
    file(`${sharedRoot}/.build.info`, 'fixture build metadata');
    file(`${sharedRoot}/Data/data.fixture`, 'fixture shared game data');
    file(`${sharedRetail}/Wow.exe`, 'retail fixture');
    file(`${sharedForever}/Wow.exe`, 'forever fixture');
    shared.settings = {wow: `${sharedRetail}/Wow.exe`, forever: `${sharedForever}/Wow.exe`};
    const sharedBridge = `${shared.prefix}/drive_c/Program Files (x86)/World of Warcraft`;
    GLib.mkdir_with_parents(sharedBridge, 0o700);
    Gio.File.new_for_path(`${sharedBridge}/_retail_`).make_symbolic_link(sharedRetail, null);
    Gio.File.new_for_path(`${sharedBridge}/_forever_`).make_symbolic_link(sharedForever, null);
    const rollbackBridge = shared.configureArchon();
    const bridgeInfo = Gio.File.new_for_path(sharedBridge).query_info(
        'standard::symlink-target', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    assert(bridgeInfo.get_symlink_target() === sharedRoot && exists(`${sharedBridge}/.build.info`) &&
        exists(`${sharedBridge}/Data/data.fixture`) && exists(`${sharedBridge}/_retail_/Wow.exe`) &&
        exists(`${sharedBridge}/_forever_/Wow.exe`),
    'A shared complete install must be exposed whole at Battle.net and Archon C: locations');
    rollbackBridge();
    assert(Gio.File.new_for_path(sharedBridge).query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) ===
        Gio.FileType.DIRECTORY && Gio.File.new_for_path(`${sharedBridge}/_retail_`).query_file_type(
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) === Gio.FileType.SYMBOLIC_LINK,
    'Rolling back a shared-root bridge must restore the previous edition links');
    const unknownAgentField = protobufString(99, 'unknown');
    const originalAgentDatabase = productDatabase(
        productRecord('agent', '', ''),
        productRecord('bna', '', ''),
    );
    const agentDatabase = bytes(originalAgentDatabase, unknownAgentField);
    const gameDatabase = productDatabase(
        productRecord('wow', '_retail_'),
        productRecord('wowf', '_forever_'),
        productRecord('wow_classic', '_classic_'),
    );
    const registration = mergeBattleNetProductDatabases(agentDatabase, gameDatabase,
        ['_retail_', '_forever_'], 'C:/Program Files (x86)/World of Warcraft');
    assert(registration.changedProducts.join() === 'wow,wowf' &&
        databaseProductCodes(registration.bytes).join() === 'agent,bna,wow,wowf',
    'Only installed WoW editions should be merged into the existing Agent registry');
    assert(new TextDecoder().decode(registration.bytes).includes('C:/Program Files (x86)/World of Warcraft') &&
        new TextDecoder().decode(registration.bytes).includes('unknown'),
    'Registered paths must be rewritten to the Battle.net C: location without discarding unknown records');
    assert(mergeBattleNetProductDatabases(registration.bytes, gameDatabase,
        ['_retail_', '_forever_'], 'C:/Program Files (x86)/World of Warcraft').changedProducts.length === 0,
    'Battle.net registry synchronization must be idempotent');
    throws(() => mergeBattleNetProductDatabases(agentDatabase,
        productDatabase(productRecord('wow', '_retail_'), productRecord('wow', '_retail_')),
        ['_retail_'], 'C:/Program Files (x86)/World of Warcraft'),
    'Duplicate');

    shared.executable = kind => kind === 'battlenet' ? '/fixture/Battle.net.exe' : null;
    shared.ensureBattleNetRuntime = async () => {};
    shared.gameProcesses.scanPrefix = () => [];
    file(`${sharedRoot}/.product.db`, gameDatabase);
    const agentDatabasePath = `${shared.prefix}/drive_c/ProgramData/Battle.net/Agent/product.db`;
    file(agentDatabasePath, agentDatabase);
    const originalDatabaseMode = Gio.File.new_for_path(agentDatabasePath)
        .query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode');
    shared.prepareLaunch = async executable => {
        assert(databaseProductCodes(GLib.file_get_contents(agentDatabasePath)[1]).join() === 'agent,bna,wow,wowf',
            'Battle.net must start only after its Agent registry has the shared install records');
        assert(executable === '/fixture/Battle.net.exe' &&
            Gio.File.new_for_path(sharedBridge).query_info(
                'standard::symlink-target', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
                .get_symlink_target() === sharedRoot,
        'Battle.net launch must repair the full install-root bridge before starting');
        return {argv: [executable], options: {}};
    };
    await shared.prepareKind('battlenet');
    const backupDirectory = `${ROOT}/backups/battlenet`;
    const backupName = shared.children(backupDirectory)[0];
    assert(backupName?.startsWith('product.db-') &&
        GLib.file_get_contents(`${backupDirectory}/${backupName}`)[1].every((byte, index) => byte === agentDatabase[index]),
    'Battle.net registry changes must retain a byte-for-byte backup before replacing the database');
    assert(Gio.File.new_for_path(agentDatabasePath).query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null)
        .get_attribute_uint32('unix::mode') === originalDatabaseMode,
    'Atomic Battle.net registry replacement must preserve its file permissions');
    await rejects(() => mergeBattleNetProductDatabases(agentDatabase, new Uint8Array([0x0a, 0xff]),
        ['_retail_'], 'C:/Program Files (x86)/World of Warcraft'), 'Truncated');
    file(agentDatabasePath, agentDatabase);
    shared.gameProcesses.scanPrefix = () => [{name: 'agent.exe'}];
    await rejects(() => shared.prepareKind('battlenet'), 'still running');
    assert(GLib.file_get_contents(agentDatabasePath)[1].every((byte, index) => byte === agentDatabase[index]),
        'A live Battle.net prefix must not have its Agent registry changed');
    file(`${sharedRoot}/_classic_/WowClassic.exe`, 'classic fixture');
    assert(shared.clientExe('wow-classic') === `${sharedBridge}/_classic_/WowClassic.exe`,
        'An additional installed edition must be discovered through the prefix bridge');
    shared.battleNetExe = () => '/fixture/Battle.net.exe';
    shared.runningBattleNet = () => [];
    shared.registerBattleNetGames = () => {};
    shared.prepareLaunch = async (executable, args) => ({argv: [executable, ...args], options: {}});
    const retailRequest = await shared.prepareBattleNetGame('wow');
    assert(retailRequest.argv[1] === '--exec=launch WoW' &&
        Gio.File.new_for_path(sharedBridge).query_info('standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target() === sharedRoot &&
        exists(`${sharedRetail}/Wow.exe`) && exists(`${sharedRoot}/_classic_/WowClassic.exe`),
    'Mixed real and bridged paths to one install must launch without replacing game folders');
    const mixed = new Launcher();
    mixed.prefix = `${temporary}/mixed-prefix`;
    const mixedRoot = `${mixed.prefix}/drive_c/Program Files (x86)/World of Warcraft`;
    const mixedAlias = `${temporary}/mixed-alias`;
    const separateForever = `${temporary}/separate-forever`;
    file(`${mixedRoot}/_retail_/Wow.exe`, 'retail fixture');
    file(`${separateForever}/Wow.exe`, 'forever fixture');
    Gio.File.new_for_path(mixedAlias).make_symbolic_link(mixedRoot, null);
    Gio.File.new_for_path(`${mixedRoot}/_forever_`).make_symbolic_link(separateForever, null);
    mixed.settings = {wow: `${mixedAlias}/_retail_/Wow.exe`, forever: `${separateForever}/Wow.exe`};
    mixed.configureArchon();
    assert(exists(`${mixedRoot}/_retail_/Wow.exe`) && exists(`${mixedRoot}/_forever_/Wow.exe`),
        'An existing client directory must be accepted when another path reaches the same directory');
    const unsafe = new Launcher();
    unsafe.prefix = `${temporary}/unsafe-prefix`;
    const unsafeBridge = `${unsafe.prefix}/drive_c/Program Files (x86)/World of Warcraft`;
    GLib.mkdir_with_parents(`${temporary}/unsafe-install/Data`, 0o700);
    file(`${temporary}/unsafe-install/.build.info`, 'fixture metadata');
    file(`${temporary}/unsafe-install/_retail_/Wow.exe`, 'retail fixture');
    unsafe.settings = {wow: `${temporary}/unsafe-install/_retail_/Wow.exe`};
    file(`${unsafeBridge}/keep.txt`, 'user-owned file');
    throws(() => unsafe.configureArchon(), 'user files');
    assert(new TextDecoder().decode(GLib.file_get_contents(`${unsafeBridge}/keep.txt`)[1]) === 'user-owned file',
        'An unexpected file in the existing C: game folder must never be deleted');
    const shortcut = `${temporary}/data/applications/${APP_ID}.wow.desktop`;
    assert(exists(shortcut), 'Selecting client must create direct shortcut');
    const readIcon = filename => {
        const entry = new GLib.KeyFile();
        entry.load_from_file(filename, GLib.KeyFileFlags.NONE);
        return entry.get_string('Desktop Entry', 'Icon');
    };
    const wowIcon = readIcon(shortcut);
    const foreverIcon = readIcon(`${temporary}/data/applications/${APP_ID}.forever.desktop`);
    const dataDir = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('data').get_path();
    assert(wowIcon === `${dataDir}/wow-retail.png` && foreverIcon === `${dataDir}/wow-forever.png` &&
        backend.applicationIcon('wow') === wowIcon && backend.applicationIcon('forever') === foreverIcon,
    'WoW rows and shortcuts must use the bundled edition artwork');
    const cached = new Launcher();
    delete cached.settings.wow;
    assert(cached.applicationIcon('wow') === wowIcon && cached.applicationIcon('forever') === foreverIcon &&
        cached.applicationIcon('wow-classic') === `${dataDir}/wow-classic.png`,
    'Bundled artwork must be available independently of client installation and local cache state');
    const archonIcon = `${dataDir}/archon.png`;
    const archonShortcut = `${temporary}/data/applications/${APP_ID}.archon.desktop`;
    const originalArchonExe = backend.archonExe;
    backend.archonExe = () => `${temporary}/Archon App.exe`;
    backend.cacheIcon('archon', GdkPixbuf.Pixbuf.new_from_file(foreverIcon));
    backend.shortcuts();
    assert(backend.applicationIcon('archon') === archonIcon && readIcon(archonShortcut) === archonIcon,
        'Archon rows and shortcuts must use bundled artwork instead of the cached executable icon');
    file(archonShortcut, '[Desktop Entry]\nType=Application\nIcon=applications-games\n');
    installLauncherDesktop(backend.bin);
    assert(readIcon(archonShortcut) === archonIcon, 'Reinstalling must refresh older Archon shortcuts');
    backend.archonExe = originalArchonExe;
    backend.cacheIcon('wow', GdkPixbuf.Pixbuf.new_from_file(foreverIcon));
    assert(backend.applicationIcon('wow') === wowIcon, 'Old cached artwork must not override bundled artwork');
    file(wow, iconExecutable(0x0000ffff));
    backend.recreateShortcuts();
    assert(readIcon(shortcut) === wowIcon && backend.applicationIcon('wow') === wowIcon,
        'Changing executable artwork must not replace the bundled icon');
    file(wow, iconExecutable(0xff0000ff));
    backend.recreateShortcuts();
    file(shortcut, new TextDecoder().decode(GLib.file_get_contents(shortcut)[1])
        .replace(/^Icon=.*$/m, 'Icon=applications-games'));
    installLauncherDesktop(backend.bin);
    assert(readIcon(shortcut) === wowIcon, 'Reinstalling must refresh older WoW shortcuts with bundled artwork');
    const malformed = `${temporary}/malformed.exe`;
    const broken = new Uint8Array(64);
    broken[0] = 0x4d;
    broken[1] = 0x5a;
    broken[60] = 0xff;
    file(malformed, broken);
    throws(() => extractWindowsIcon(malformed), 'bounds');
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
    for (const [folder, executable] of [['_classic_', 'WowClassic.exe'], ['_Classic_Era_', 'WowClassic.exe'], ['_classic_anniversary_', 'WowClassic.exe'],
        ['_retail_ptr_', 'WowT.exe'], ['_classic_beta_', 'WowClassicB.exe'], ['_future_', 'Wow.exe']])
        file(`${managedRoot}/${folder}/${executable}`, iconExecutable(0x0000ffff));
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
    const classicIcon = `${dataDir}/wow-classic.png`;
    assert(readIcon(`${temporary}/data/applications/${APP_ID}.wow-classic.desktop`) === classicIcon &&
        readIcon(`${temporary}/data/applications/${APP_ID}.wow-classic_era.desktop`) === classicIcon &&
        new Launcher().applicationIcon('wow-classic_anniversary') === classicIcon,
    'Classic editions must use the bundled Classic icon');
    const futureIcon = new Launcher().applicationIcon('wow-future');
    assert(futureIcon?.startsWith(`${ROOT}/shortcut-icons/wow-future-`) &&
        GdkPixbuf.Pixbuf.new_from_file(futureIcon).get_width() === 4,
    'An unknown WoW edition without bundled artwork must still use its extracted icon');
    assert(!exists(ptrShortcut), 'Previously created PTR shortcuts must be removed when hidden by default');
    const staleLauncher = new Launcher();
    backend.setShowTestClients(true);
    staleLauncher.shortcuts();
    assert(exists(ptrShortcut) && readIcon(ptrShortcut) === wowIcon && new Launcher().settings.showTestClients === true,
        'Showing test clients must persist and remain visible when an older launcher process refreshes shortcuts');
    backend.setShowTestClients(false);
    assert(!exists(ptrShortcut) && new Launcher().settings.showTestClients === false &&
        backend.clientExe('wow-retail_ptr'), 'Hiding test clients must remove shortcuts without losing the installation');

    const cf = new Launcher();
    cf.distro = () => distroById('arch');
    cf.iconCache = {};
    cf.cacheIcon('curseforge', GdkPixbuf.Pixbuf.new_from_file(archonIcon));
    cf.cacheIcon('curseforge-windows', GdkPixbuf.Pixbuf.new_from_file(archonIcon));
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
    const cfShortcut = `${temporary}/data/applications/${APP_ID}.curseforge-appimage.desktop`;
    const cfIcon = `${dataDir}/curseforge.png`;
    assert(readIcon(cfShortcut) === cfIcon, 'CurseForge shortcuts must use the bundled icon');
    cf.curseforge.modes = () => ['native', 'appimage', 'windows'].map(id => ({id, label: id}));
    cf.curseforge.executable = () => '/fixture/curseforge';
    cf.shortcuts();
    for (const mode of ['native', 'appimage', 'windows']) {
        const desktop = `${temporary}/data/applications/${APP_ID}.curseforge-${mode}.desktop`;
        assert(cf.applicationIcon(`curseforge-${mode}`) === cfIcon && readIcon(desktop) === cfIcon,
            `CurseForge ${mode} rows and shortcuts must prefer bundled artwork over old cached icons`);
        file(desktop, '[Desktop Entry]\nType=Application\nIcon=applications-games\n');
    }
    installLauncherDesktop(cf.bin);
    for (const mode of ['native', 'appimage', 'windows'])
        assert(readIcon(`${temporary}/data/applications/${APP_ID}.curseforge-${mode}.desktop`) === cfIcon,
            `Reinstalling must migrate the CurseForge ${mode} shortcut to bundled artwork`);
    delete cf.curseforge.modes;
    delete cf.curseforge.executable;
    cf.download = () => { throw new Error('Already installed must not download'); };
    await cf.curseforge.install('appimage');
    await rejects(() => cf.curseforge.install('appimage', true), 'Already installed must not download');
    assert(exists(cf.curseforge.executable('appimage')), 'A failed reinstall must preserve the existing AppImage');
    let reinstallDownloads = 0;
    cf.download = async (_url, filename) => {
        reinstallDownloads++;
        file(filename, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x41, 0x49, 2, 1]));
    };
    await cf.curseforge.install('appimage', true);
    assert(reinstallDownloads === 1 && exists(cf.curseforge.executable('appimage')),
        'Reinstall must replace the existing AppImage after a successful download');
    cf.runningCompanion = () => [{pid: 123, startTime: '1'}];
    await rejects(() => cf.curseforge.uninstall('appimage'), 'Close');
    cf.runningCompanion = () => [];
    await cf.curseforge.uninstall('appimage');
    assert(!cf.curseforge.executable('appimage'), 'AppImage uninstall must remove only the installed file');
    const externalCurseforge = `${temporary}/external-curseforge`;
    const escapedRoot = `${temporary}/escaped-curseforge`;
    file(`${externalCurseforge}/CurseForge.AppImage`, 'keep');
    GLib.mkdir_with_parents(escapedRoot, 0o700);
    Gio.File.new_for_path(`${escapedRoot}/curseforge`).make_symbolic_link(externalCurseforge, null);
    const escaped = new CurseForge(cf, escapedRoot);
    await rejects(() => escaped.uninstall('appimage'), 'outside');
    assert(exists(`${externalCurseforge}/CurseForge.AppImage`), 'Uninstall must not follow an external folder link');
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
    packageLauncher.run = async argv => {
        calls.push(argv);
        return argv.includes('--simulate') ? 'Remv curseforge [1]\nRemv unrelated [1]\n' : '';
    };
    await rejects(() => ubuntu.uninstallCurseforge(packageLauncher, ['/usr/bin/pkexec']), 'additional packages');
    packageLauncher.run = async argv => {
        calls.push(argv);
        return argv.includes('--simulate') ? 'Remv curseforge [1]\n' : '';
    };
    await ubuntu.uninstallCurseforge(packageLauncher, ['/usr/bin/pkexec']);
    assert(calls.at(-1).join(' ') === '/usr/bin/pkexec /usr/bin/apt-get remove -y curseforge',
        'Native uninstall must remove only the CurseForge package with authorization');
    const archonReinstall = new Launcher();
    archonReinstall.prefix = `${temporary}/archon-reinstall-prefix`;
    archonReinstall.runningCompanion = () => [];
    archonReinstall.ensureDependency = async () => '/fixture/7zz';
    archonReinstall.ensureUmu = async () => {};
    archonReinstall.ensureProton = async () => {};
    archonReinstall.release = async () => ({tag_name: 'v1', assets: [asset('archon.exe')]});
    archonReinstall.downloadAsset = async (_asset, filename) => file(filename, 'installer');
    archonReinstall.configureArchon = () => {};
    archonReinstall.shortcuts = () => {};
    const originalArchonRun = archonReinstall.run.bind(archonReinstall);
    archonReinstall.run = async argv => {
        if (argv[0] !== '/fixture/7zz')
            return originalArchonRun(argv);
        const destination = argv.find(argument => argument.startsWith('-o')).slice(2);
        if (destination.endsWith('/outer'))
            file(`${destination}/$PLUGINSDIR/app-64.7z`, 'archive');
        else
            file(`${destination}/Archon App.exe`, 'new version');
        return '';
    };
    const oldArchon = `${archonReinstall.prefix}/drive_c/Program Files (x86)/archon/Archon App.exe`;
    file(oldArchon, 'old version');
    writeJson(`${ROOT}/archon.json`, {version: 'v1'});
    await archonReinstall.installArchon(true);
    assert(new TextDecoder().decode(GLib.file_get_contents(oldArchon)[1]) === 'new version',
        'Explicit Archon reinstall must replace even an already-current installation');
    const removal = new Launcher();
    removal.prefix = `${temporary}/companion-removal-prefix`;
    removal.settings = {};
    removal.shortcuts = () => {};
    removal.runningCompanion = () => [];
    const archonFolder = `${removal.prefix}/drive_c/Program Files (x86)/archon`;
    const archonSettings = `${removal.prefix}/drive_c/users/steamuser/AppData/Roaming/Archon App/settings.json`;
    file(`${archonFolder}/Archon App.exe`, 'application');
    file(archonSettings, 'keep');
    removal.uninstallMounts = () => [`${archonFolder}/mounted`];
    await rejects(() => removal.uninstallArchon(), 'containing a mount');
    assert(exists(`${archonFolder}/Archon App.exe`), 'Archon uninstall must refuse folders containing mounts');
    removal.uninstallMounts = () => [];
    await removal.uninstallArchon();
    assert(!exists(archonFolder) && exists(archonSettings), 'Archon uninstall must preserve user settings');
    const windowsFolder = `${removal.prefix}/drive_c/users/steamuser/AppData/Local/Programs/CurseForge`;
    file(`${windowsFolder}/CurseForge.exe`, 'application');
    await rejects(() => removal.curseforge.uninstall('windows'), 'uninstaller not found');
    file(`${windowsFolder}/Uninstall CurseForge.exe`, 'uninstaller');
    let launchedUninstaller;
    removal.execute = async executable => {
        launchedUninstaller = executable;
        Gio.File.new_for_path(`${windowsFolder}/CurseForge.exe`).delete(null);
    };
    await removal.curseforge.uninstall('windows');
    assert(launchedUninstaller === `${windowsFolder}/Uninstall CurseForge.exe`,
        'Windows CurseForge removal must invoke the vendor uninstaller');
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
    file(battle, iconExecutable(0xffff00ff));
    assert(backend.battleNetExe() === battle, 'Versioned Battle.net layout must be found');
    backend.download = () => { throw new Error('Unexpected download'); };
    backend.ensureBattleNetRuntime = async () => { runtimeChecks++; };
    await backend.installBattleNet();
    assert(runtimeChecks === 2, 'Battle.net installation must check the runtime even for an existing installation');
    const battleDesktop = `${temporary}/data/applications/${APP_ID}.battlenet.desktop`;
    assert(exists(battleDesktop), 'Existing install needs shortcut');
    backend.recreateShortcuts();
    const desktopText = () => new TextDecoder().decode(GLib.file_get_contents(battleDesktop)[1]);
    const battleIcon = `${dataDir}/battlenet.png`;
    assert(desktopText().includes(`Icon=${battleIcon}\n`) && new Launcher().applicationIcon('battlenet') === battleIcon,
        'Battle.net rows and shortcuts must use the bundled icon');
    file(battleDesktop, '[Desktop Entry]\nType=Application\nIcon=applications-internet\n');
    installLauncherDesktop(backend.bin);
    assert(desktopText().includes(`Icon=${battleIcon}\n`), 'Reinstalling must refresh older Battle.net shortcuts');

    const proton = `${ROOT}/fixture-proton`;
    file(`${proton}/proton`);
    backend.proton = {version: 'v1', directory: proton};
    backend.release = () => { throw new Error('Unexpected network'); };
    await backend.ensureProton();
    backend.ensureUmu = async () => ['/fixture/umu-run'];
    const prepared = await backend.prepareLaunch(wow);
    assert(prepared.argv.length === 2 && prepared.argv[1] === wow, 'Paths with spaces must be one argv entry');
    assert(prepared.options.env.WINEPREFIX === backend.prefix &&
        prepared.options.env.PROTONPATH === proton && prepared.options.env.PROTON_VERB === 'run',
    'UMU must use the managed prefix and chosen Proton without waiting for other prefix applications to exit');
    const logFile = prepared.options.logFile;
    const {startProcess, finishProcess} = await import('../src/core.js');
    await finishProcess(startProcess(['/bin/sh', '-c', 'printf "stdout fixture\\n"; printf "stderr fixture\\n" >&2'],
        {logFile}));
    assert(readLog(logFile).includes('stdout fixture') && readLog(logFile).includes('stderr fixture'),
        'Launch logs must persist both stdout and stderr');
    await rejects(() => finishProcess(startProcess(['/bin/sh', '-c', 'echo crash-fixture; exit 3'],
        {logFile: `${logDirectory()}/failed.log`})), 'crash-fixture');
    assert(readLog(logFile, 8).startsWith('[Earlier log output omitted]'), 'Log reads must be bounded');
    const stop = new Launcher();
    stop.prefix = `${temporary}/stop-prefix`;
    stop.proton = {directory: proton};
    GLib.mkdir_with_parents(stop.prefix, 0o700);
    file(`${proton}/files/bin/wineserver`, 'fixture');
    let stopCommand;
    stop.run = async (argv, options) => { stopCommand = {argv, options}; };
    await stop.stopWine();
    assert(stopCommand.argv.join('|') === `${proton}/files/bin/wineserver|-k` &&
        stopCommand.options.env.WINEPREFIX === stop.prefix,
    'Force stop must use the selected Proton server scoped to the launcher prefix');
    stop.proton = {};
    await rejects(() => stop.stopWine(), 'not found');
    const downloads = `${temporary}/Downloads`;
    file(`${temporary}/config/user-dirs.dirs`, `XDG_DOWNLOAD_DIR="${downloads}"\n`);
    GLib.reload_user_special_dirs_cache();
    appendLauncherLog(`fixture-error ${GLib.get_home_dir()}/private-path password=secret-fixture`);
    const diagnostics = new Launcher();
    diagnostics.prefix = `${temporary}/diagnostic-prefix`;
    file(`${diagnostics.prefix}/drive_c/users/steamuser/AppData/Roaming/Archon App/logs/main.log`, 'archon-crash-fixture');
    const exported = await exportDiagnostics(diagnostics);
    const reportText = readLog(exported.filename, 2 * 1024 * 1024);
    assert(exported.downloads === downloads && exported.filename.startsWith(`${downloads}/`) &&
        reportText.includes('fixture-error') && reportText.includes('archon-crash-fixture') &&
        !reportText.includes('secret-fixture') && !reportText.includes(GLib.get_home_dir()),
    'Diagnostics must export recent application logs to Downloads and redact home paths and obvious credentials');
    assert((Gio.File.new_for_path(exported.filename).query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null)
        .get_attribute_uint32('unix::mode') & 0o077) === 0, 'Diagnostic reports must be private');
    const gameLaunch = new Launcher();
    gameLaunch.battleNetExe = () => battle;
    gameLaunch.configureArchon = () => {};
    gameLaunch.ensureBattleNetRuntime = async () => {};
    let registrations = 0;
    gameLaunch.registerBattleNetGames = () => { registrations++; };
    gameLaunch.runningBattleNet = () => [];
    gameLaunch.prepareLaunch = async (executable, args) => ({argv: [executable, ...args], options: {}});
    for (const [kind, code] of [['wow', 'WoW'], ['forever', 'WoWF'], ['wow-classic', 'WoWC']]) {
        const request = await gameLaunch.prepareBattleNetGame(kind);
        assert(battleNetGameCode(kind) === code && request.argv[1] === `--exec=launch ${code}` && !request.manual,
            `${kind} must request its Battle.net game family`);
    }
    for (const kind of ['wow-classic_era', 'wow-classic_anniversary', 'wow-retail_ptr', 'wow-future']) {
        const request = await gameLaunch.prepareBattleNetGame(kind);
        assert(request.manual && request.argv.length === 1,
            `${kind} must open Battle.net without requesting the wrong edition`);
    }
    assert(registrations === 7, 'A stopped Battle.net must register discovered games before launch');
    gameLaunch.runningBattleNet = () => [{name: 'agent.exe'}];
    await gameLaunch.prepareBattleNetGame('wow');
    const openOnly = await gameLaunch.prepareBattleNetGame('wow', {openOnly: true});
    assert(openOnly.manual && openOnly.argv.length === 1,
        'Opening Battle.net for installation must not request an existing game');
    assert(registrations === 7, 'A running Battle.net prefix must not have its registry modified');
    gameLaunch.battleNetExe = () => null;
    await rejects(() => gameLaunch.prepareBattleNetGame('wow'), 'Install Battle.net');
    const companionSettings = new Launcher();
    companionSettings.distro = () => distroById('arch');
    companionSettings.setCurseforgeMode('windows');
    companionSettings.setCompanionLaunch(true);
    const restartedSettings = new Launcher();
    restartedSettings.distro = () => distroById('arch');
    assert(restartedSettings.settings.launchCompanions && restartedSettings.companionCurseforgeMode() === 'windows',
        'Companion launch and selected CurseForge mode must survive restart');
    throws(() => restartedSettings.setCurseforgeMode('invalid'), 'not supported');
    companionSettings.setCompanionLaunch(false);
    const repository = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent();
    const headlessFixture = `${temporary}/headless-launch.js`;
    file(headlessFixture, `
import {Launcher} from '${repository.get_child('src').get_child('core.js').get_uri()}';
import GLib from 'gi://GLib';
const prepared = [];
const game = ARGV[1];
Launcher.prototype.runningGames = () => new Map();
Launcher.prototype.ensureGameForLaunch = async function () {
    this.settings.launchCompanions = GLib.getenv('LWL_TEST_COMPANIONS') === 'true';
    return true;
};
Launcher.prototype.battleNetExe = () => '/fixture/Battle.net.exe';
Launcher.prototype.companionCurseforgeMode = () => 'appimage';
Launcher.prototype.runningCompanion = kind => GLib.getenv('LWL_TEST_RUNNING') === kind ? [{pid: 123}] : [];
Launcher.prototype.prepareKind = async kind => {
    prepared.push(kind);
    return {argv: ['/bin/true'], options: {}};
};
Launcher.prototype.prepareBattleNetGame = async kind => {
    prepared.push('battle-' + kind);
    return {argv: ['/bin/true'], options: {}, manual: false};
};
await import('${repository.get_child('src').get_child('main.js').get_uri()}');
const expected = ['battle-' + game];
if (GLib.getenv('LWL_TEST_COMPANIONS') === 'true') {
    for (const kind of ['archon', 'curseforge-appimage']) {
        if (GLib.getenv('LWL_TEST_RUNNING') !== kind)
            expected.push(kind);
    }
}
if (prepared.join() !== expected.join())
    throw new Error('Desktop shortcut did not honor the companion setting.');
`);
    for (const game of ['wow', 'forever']) {
        for (const enabled of ['true', 'false']) {
            const headlessOutput = await backend.run(['gjs', '-m', headlessFixture, '--launch', game],
                {env: {LWL_TEST_COMPANIONS: enabled}});
            assert(headlessOutput.includes('from Battle.net'),
                'Desktop shortcuts must use the Battle.net game launch flow');
        }
    }
    await backend.run(['gjs', '-m', headlessFixture, '--launch', 'wow'],
        {env: {LWL_TEST_COMPANIONS: 'true', LWL_TEST_RUNNING: 'archon'}});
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
