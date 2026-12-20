import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import {detectDistro} from './distros/index.js';
import {authorization} from './system.js';
import {CurseForge} from './curseforge.js';
import {SelfUpdate} from './self-update.js';
import {WindowsDrives} from './windows-drives.js';
import {decodeWindowsIcon, extractWindowsIcon} from './windows-icons.js';
import {GameProcesses, identity as fileIdentity} from './game-processes.js';
import {mergeBattleNetProductDatabases} from './battlenet-registration.js';
import {readLog, launchLogFile} from './diagnostics.js';

export const APP_ID = 'io.github.Slackwise.LinuxWoWLauncher';
export const ROOT = GLib.build_filenamev([GLib.get_user_data_dir(), 'linux-wow-launcher']);
const CONFIG = GLib.build_filenamev([GLib.get_user_config_dir(), 'linux-wow-launcher', 'settings.json']);
const path = (...parts) => GLib.build_filenamev(parts);
export const exists = filename => GLib.file_test(filename, GLib.FileTest.EXISTS);
const directory = filename => GLib.file_test(filename, GLib.FileTest.IS_DIR);
const editionFolder = name => /^_[a-z0-9][a-z0-9_]*_$/i.test(name);
const BATTLE_NET_PROCESSES = new Set(['agent.exe', 'battle.net.exe', 'battle.net launcher.exe']);
const CURSEFORGE_APPIMAGE_PROCESSES = new Set(['curseforge', 'curseforge.appimage']);

function editionKind(folder) {
    if (!editionFolder(folder))
        return null;
    const name = folder.slice(1, -1).toLowerCase();
    return name === 'retail' ? 'wow' : name === 'forever' ? 'forever' : `wow-${name}`;
}

export function wowEditionLabel(kind) {
    const labels = {wow: 'World of Warcraft', forever: 'World of Warcraft Forever',
        'wow-classic': 'WoW Classic', 'wow-classic_era': 'WoW Classic Era',
        'wow-classic_anniversary': 'WoW Classic Anniversary',
        'wow-ptr': 'WoW PTR', 'wow-beta': 'WoW Beta'};
    return labels[kind] ?? `WoW ${kind.slice(4).replace(/_/g, ' ')}`;
}

export function wowEditionGroup(kind) {
    if (kind === 'wow' || /^wow-retail(?:_|$)/.test(kind))
        return 'retail';
    if (kind === 'forever' || /^wow-forever(?:_|$)/.test(kind))
        return 'forever';
    if (/^wow-(?:classic|anniversary)(?:_|$)/.test(kind))
        return 'classic';
    return 'other';
}

export function isWowTestClient(kind, executable) {
    return kind.replace(/^wow-/, '').split('_').some(part => /^(?:ptr|beta)\d*$/i.test(part)) ||
        /^(?:wow|wowclassic)[tb]\.exe$/i.test(GLib.path_get_basename(executable));
}

export const isWowKind = kind => kind === 'wow' || kind === 'forever' || /^wow-[a-z0-9][a-z0-9_]*$/.test(kind);

export function battleNetGameCode(kind) {
    return {wow: 'WoW', forever: 'WoWF', 'wow-classic': 'WoWC'}[kind] ?? null;
}

export function readJson(filename, fallback = {}) {
    if (!exists(filename))
        return fallback;
    const [, bytes] = GLib.file_get_contents(filename);
    return JSON.parse(new TextDecoder().decode(bytes));
}

export function writeJson(filename, value) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(filename), 0o700);
    GLib.file_set_contents(filename, JSON.stringify(value, null, 2) + '\n');
}

export function desktopQuote(value) {
    if (/[\r\n\0]/.test(value))
        throw new Error('Desktop commands cannot contain newlines or NUL.');
    return `"${value.replace(/\\/g, '\\\\\\\\').replace(/(["`$])/g, '\\\\$1').replace(/%/g, '%%')}"`;
}

function desktopValue(value) {
    return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}

function iconSource() {
    return Gio.File.new_for_uri(import.meta.url).get_parent().get_parent()
        .get_child('data').get_child(`${APP_ID}.svg`);
}

function bundledIcon(kind) {
    const group = isWowKind(kind) ? wowEditionGroup(kind) : null;
    const name = kind === 'battlenet' ? 'battlenet.png' :
        kind === 'archon' ? 'archon.png' :
        ['curseforge-native', 'curseforge-appimage', 'curseforge-windows'].includes(kind) ? 'curseforge.png' :
        group === 'retail' ? 'wow-retail.png' :
            group === 'forever' ? 'wow-forever.png' :
                group === 'classic' ? 'wow-classic.png' : null;
    if (!name)
        return null;
    const filename = iconSource().get_parent().get_child(name).get_path();
    if (!exists(filename))
        throw new Error(`Bundled application icon is missing: ${filename}`);
    return filename;
}

export function launcherIconName() {
    const [, bytes] = GLib.file_get_contents(iconSource().get_path());
    const digest = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
    return `${APP_ID}-${digest.slice(0, 12)}`;
}

function installVersionedIcon(forceRefresh = false) {
    const theme = path(GLib.get_user_data_dir(), 'icons', 'hicolor');
    const icons = path(theme, 'scalable', 'apps');
    GLib.mkdir_with_parents(icons, 0o755);
    const name = launcherIconName();
    const destination = Gio.File.new_for_path(path(icons, `${name}.svg`));
    let copy = true;
    if (destination.query_exists(null)) {
        const [, bytes] = GLib.file_get_contents(destination.get_path());
        const digest = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
        copy = `${APP_ID}-${digest.slice(0, 12)}` !== name;
    }
    if (copy)
        iconSource().copy(destination, Gio.FileCopyFlags.OVERWRITE, null, null);
    if (copy || forceRefresh) {
        const directory = Gio.File.new_for_path(theme);
        const previous = directory.query_info(Gio.FILE_ATTRIBUTE_TIME_MODIFIED, Gio.FileQueryInfoFlags.NONE, null)
            .get_attribute_uint64(Gio.FILE_ATTRIBUTE_TIME_MODIFIED);
        const cache = directory.get_child('icon-theme.cache');
        const cacheTime = cache.query_exists(null) ?
            cache.query_info(Gio.FILE_ATTRIBUTE_TIME_MODIFIED, Gio.FileQueryInfoFlags.NONE, null)
                .get_attribute_uint64(Gio.FILE_ATTRIBUTE_TIME_MODIFIED) : 0;
        // GTK checks whole seconds and ignores caches older than the theme directory.
        const seconds = Math.max(Math.floor(GLib.get_real_time() / 1000000), previous, cacheTime) + 1;
        directory.set_attribute_uint64(Gio.FILE_ATTRIBUTE_TIME_MODIFIED, seconds, Gio.FileQueryInfoFlags.NONE, null);
    }
    return name;
}

export function installLauncherDesktop(bin) {
    const applications = path(GLib.get_user_data_dir(), 'applications');
    const icons = path(GLib.get_user_data_dir(), 'icons', 'hicolor', 'scalable', 'apps');
    GLib.mkdir_with_parents(applications, 0o755);
    const name = installVersionedIcon(true);
    const icon = desktopValue(path(icons, `${name}.svg`));
    iconSource().copy(Gio.File.new_for_path(path(icons, `${APP_ID}.svg`)), Gio.FileCopyFlags.OVERWRITE, null, null);
    GLib.file_set_contents(path(applications, `${APP_ID}.desktop`),
        `[Desktop Entry]\nType=Application\nName=Linux WoW Launcher\nComment=Battle.net, World of Warcraft and Archon with Proton-CachyOS\nExec=/usr/bin/env ${desktopQuote(bin)}\nIcon=${icon}\nTerminal=false\nCategories=Game;\nStartupNotify=true\n`);
    const enumerator = Gio.File.new_for_path(applications).enumerate_children(
        'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    try {
        let info;
        while ((info = enumerator.next_file(null))) {
            const filename = info.get_name();
            if (info.get_file_type() !== Gio.FileType.REGULAR || !filename.startsWith(`${APP_ID}.`) || !filename.endsWith('.desktop'))
                continue;
            const kind = filename.slice(APP_ID.length + 1, -'.desktop'.length);
            if (!isWowKind(kind) && !['battlenet', 'archon', 'curseforge-native', 'curseforge-appimage', 'curseforge-windows'].includes(kind))
                continue;
            const bundled = bundledIcon(kind);
            if (!bundled)
                continue;
            const target = path(applications, filename);
            const [, bytes] = GLib.file_get_contents(target);
            const contents = new TextDecoder().decode(bytes);
            const shortcutIcon = desktopValue(bundled ?? icon);
            const updated = /^Icon=.*$/m.test(contents) ?
                contents.replace(/^Icon=.*$/m, () => `Icon=${shortcutIcon}`) : `${contents.trimEnd()}\nIcon=${shortcutIcon}\n`;
            if (updated !== contents)
                GLib.file_set_contents(target, updated);
        }
    } finally {
        enumerator.close(null);
    }
}

export function selectAsset(release, kind) {
    const patterns = {
        proton: /-slr-x86_64\.tar\.(xz|gz|zst)$/,
        umu: /-zipapp\.tar$/,
        archon: /\.exe$/,
    };
    const matches = release.assets?.filter(asset => patterns[kind]?.test(asset.name)) ?? [];
    if (matches.length !== 1)
        throw new Error(`Expected one ${kind} asset in ${release.tag_name}; found ${matches.length}.`);
    const asset = matches[0];
    if (asset.name.includes('/') || /[\r\n\0]/.test(asset.name))
        throw new Error('Invalid release asset filename.');
    if (!asset.browser_download_url.startsWith('https://github.com/'))
        throw new Error('Unexpected release download host.');
    if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? ''))
        throw new Error(`No SHA-256 digest published for ${asset.name}.`);
    return asset;
}

function umuAsset(release) {
    if (typeof release.tag_name !== 'string' || !release.tag_name.trim())
        throw new Error('UMU release has no version tag.');
    return selectAsset(release, 'umu');
}

export function stripBattleNetRegistry(contents) {
    return contents.split(/(?=^\[)/m).filter(block => {
        const header = block.match(/^\[([^\]]+)\]/);
        if (!header)
            return true;
        const key = header[1].replace(/\\\\/g, '\\');
        return !/^Software\\(?:WOW6432Node\\)?(?:Blizzard Entertainment\\)?Battle\.net(?:\\|$)/i.test(key) &&
            !/^Software\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\Battle\.net(?:\\|$)/i.test(key);
    }).join('');
}

const processLogs = new WeakMap();

export function startProcess(argv, {cwd, env = {}, inheritOutput = false, logFile} = {}) {
    const launcher = new Gio.SubprocessLauncher({
        flags: logFile ? Gio.SubprocessFlags.STDERR_MERGE : inheritOutput ? Gio.SubprocessFlags.NONE :
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
    });
    if (logFile) {
        const file = Gio.File.new_for_path(logFile).create(Gio.FileCreateFlags.PRIVATE, null);
        file.close(null);
        launcher.set_stdout_file_path(logFile);
    }
    if (cwd)
        launcher.set_cwd(cwd);
    for (const [key, value] of Object.entries(env))
        launcher.setenv(key, value, true);
    const process = launcher.spawnv(argv);
    if (logFile)
        processLogs.set(process, logFile);
    return process;
}

export function processResult(process) {
    return new Promise((resolve, reject) => {
        process.communicate_utf8_async(null, null, (source, result) => {
            try {
                const [, output] = source.communicate_utf8_finish(result);
                const logfile = processLogs.get(source);
                resolve({output: logfile ? readLog(logfile, 8192) : output,
                    code: source.get_if_exited() ? source.get_exit_status() : -1});
            } catch (error) {
                reject(error);
            }
        });
    });
}

export async function finishProcess(process) {
    const {output, code} = await processResult(process);
    if (code !== 0)
        throw new Error(`Command failed: ${output.trim() || 'no diagnostic output'}`);
    return output;
}

export class Launcher {
    constructor(report = () => {}, confirmPackages = async () => false) {
        this.report = report;
        this.confirmPackages = confirmPackages;
        this.findProgram = name => GLib.find_program_in_path(name);
        this.distro = () => detectDistro();
        this.settings = readJson(CONFIG);
        this.iconCache = readJson(path(ROOT, 'shortcut-icons', 'icons.json'));
        if (!this.iconCache || typeof this.iconCache !== 'object' || Array.isArray(this.iconCache))
            throw new Error('Invalid local icon cache metadata.');
        this.proton = readJson(path(ROOT, 'proton.json'));
        this.prefix = path(ROOT, 'prefix');
        this.gameProcesses = new GameProcesses();
        this.bin = path(GLib.get_home_dir(), '.local', 'bin', 'linux-wow-launcher');
        this.curseforge = new CurseForge(this, ROOT);
        this.selfUpdate = new SelfUpdate(this, ROOT, installLauncherDesktop);
        this.windowsDrives = new WindowsDrives(this);
        GLib.mkdir_with_parents(ROOT, 0o700);
    }

    async run(argv, options) {
        return finishProcess(startProcess(argv, options));
    }

    async runResult(argv, allowedCodes = [0]) {
        const result = await processResult(startProcess(argv));
        if (!allowedCodes.includes(result.code))
            throw new Error(`Command failed: ${result.output.trim() || `exit ${result.code}`}`);
        return result;
    }

    async ensureDependency(kind) {
        if (!['python', '7zip'].includes(kind))
            throw new Error(`Unknown dependency: ${kind}`);
        const programs = kind === 'python' ? ['python3'] : ['7zz', '7z'];
        const available = () => programs.map(name => this.findProgram(name)).find(Boolean);
        if (available())
            return available();
        const distro = this.distro();
        const packageName = distro?.dependencyPackage(kind) ?? (kind === 'python' ? 'Python 3' : '7-Zip');
        if (!distro?.manager(this))
            throw new Error(`Install ${packageName} using your distro's package manager, then retry.`);
        if (!await this.confirmPackages(packageName))
            throw new Error(`Installation cancelled. ${packageName} is required for this feature.`);
        const authorize = authorization(this);
        if (!authorize)
            throw new Error(`Graphical authorization is unavailable. Install ${packageName} using your package manager, then retry.`);
        this.report(`Installing missing system dependency: ${packageName}. Authorize in the system prompt.`);
        await distro.installPackages(this, authorize, [packageName]);
        const installed = available();
        if (!installed)
            throw new Error(`Package installation completed but ${programs.join(' / ')} is still missing.`);
        return installed;
    }

    async ensureBattleNetRuntime() {
        const distro = this.distro();
        if (!distro?.manager(this)) {
            this.report('Automatic Battle.net runtime setup is unavailable on this distro. Provide the 32-bit loader, Vulkan loader and matching graphics libraries using your distro tools.');
            return;
        }
        const plan = await distro.checkBattleNetRuntime(this);
        if (!plan.packages.length)
            return;
        const detail = [
            'Battle.net needs the host 32-bit runtime and Vulkan libraries matching your installed graphics driver.',
            plan.enableI386 ? 'Ubuntu i386 package support will be enabled and APT indexes refreshed.' : '',
            distro.id === 'arch' ? 'The multilib repository must already be enabled. This app will not refresh pacman indexes or perform a system upgrade.' : '',
            'Only the missing packages and their dependencies will be requested. Administrator authorization is required; Proton and Battle.net remain user-local.',
        ].filter(Boolean).join('\n\n');
        if (!await this.confirmPackages(plan.packages.join(', '), detail))
            throw new Error('Installation cancelled. The 32-bit runtime is required to run Battle.net.');
        const authorize = authorization(this);
        if (!authorize)
            throw new Error(`Graphical authorization is unavailable. Install ${plan.packages.join(', ')} using your distro tools, then retry.`);
        this.report('Installing missing Battle.net runtime libraries. Authorize in the system prompt.');
        await distro.installBattleNetRuntime(this, authorize, plan);
        const remaining = await distro.checkBattleNetRuntime(this);
        if (remaining.packages.length)
            throw new Error(`Battle.net runtime setup is incomplete: ${remaining.packages.join(', ')}.`);
    }

    async release(repo) {
        const output = await this.run([
            'curl', '--fail', '--silent', '--show-error', '--location',
            '--proto', '=https', '--proto-redir', '=https', '--retry', '3',
            '--connect-timeout', '30', '--max-time', '120',
            '-H', 'Accept: application/vnd.github+json',
            `https://api.github.com/repos/${repo}/releases/latest`,
        ]);
        return JSON.parse(output);
    }

    async download(url, filename) {
        this.report(`Downloading ${GLib.path_get_basename(filename)}...`);
        await this.run([
            'curl', '--fail', '--silent', '--show-error', '--location',
            '--proto', '=https', '--proto-redir', '=https', '--retry', '3',
            '--connect-timeout', '30', '--output', filename, url,
        ]);
    }

    async downloadAsset(asset, filename) {
        await this.download(asset.browser_download_url, filename);
        const actual = (await this.run(['sha256sum', filename])).split(/\s/)[0];
        if (`sha256:${actual}` !== asset.digest)
            throw new Error(`Checksum mismatch for ${asset.name}.`);
    }

    async temporary(operation) {
        const temp = GLib.dir_make_tmp('linux-wow-launcher-XXXXXX');
        try {
            return await operation(temp);
        } finally {
            await this.run(['rm', '-rf', '--', temp]);
        }
    }

    async extractTar(archive, destination) {
        const listing = await this.run(['tar', '-tf', archive]);
        const names = listing.trim().split('\n');
        if (names.some(name => name.startsWith('/') || name.split('/').includes('..')))
            throw new Error('Unsafe paths in release archive.');
        GLib.mkdir_with_parents(destination, 0o700);
        await this.run(['tar', '-xf', archive, '-C', destination, '--no-same-owner']);
    }

    async checkProtonUpdate() {
        const release = await this.release('CachyOS/proton-cachyos');
        selectAsset(release, 'proton');
        const installed = this.proton.directory && exists(path(this.proton.directory, 'proton'));
        return {
            release, latestVersion: release.tag_name,
            installedVersion: installed ? this.proton.version : null,
            updateAvailable: !installed || this.proton.version !== release.tag_name,
        };
    }

    async ensureProton(update = false, checkedRelease = null) {
        if (this.proton.directory && exists(path(this.proton.directory, 'proton')) && !update)
            return;
        if ((await this.run(['uname', '-m'])).trim() !== 'x86_64')
            throw new Error('This launcher currently supports x86_64 Linux only.');
        this.report('Checking latest Proton-CachyOS release...');
        const release = checkedRelease ?? await this.release('CachyOS/proton-cachyos');
        const asset = selectAsset(release, 'proton');
        if (this.proton.version === release.tag_name && this.proton.directory &&
            exists(path(this.proton.directory, 'proton')))
            return;
        await this.temporary(async temp => {
            const archive = path(temp, asset.name);
            await this.downloadAsset(asset, archive);
            const staging = path(ROOT, 'proton', `.staging-${GLib.uuid_string_random()}`);
            try {
                await this.extractTar(archive, staging);
                const entries = this.children(staging).filter(name => exists(path(staging, name, 'proton')));
                if (entries.length !== 1)
                    throw new Error('The Proton archive does not contain one compatibility tool.');
                const destination = path(ROOT, 'proton', GLib.uuid_string_random());
                Gio.File.new_for_path(staging).move(Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
                const selected = {version: release.tag_name, directory: path(destination, entries[0])};
                writeJson(path(ROOT, 'proton.json'), selected);
                this.proton = selected;
            } finally {
                if (exists(staging))
                    await this.run(['rm', '-rf', '--', staging]);
            }
        });
    }

    children(folder) {
        if (!directory(folder))
            return [];
        const enumerator = Gio.File.new_for_path(folder).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        const names = [];
        try {
            let info;
            while ((info = enumerator.next_file(null)))
                names.push(info.get_name());
        } finally {
            enumerator.close(null);
        }
        return names.sort();
    }

    async checkUmuUpdate() {
        const system = this.findProgram('umu-run');
        if (system)
            return {source: 'system', updateAvailable: false,
                message: `Using system UMU at ${system}. Update it through its package manager.`};
        const local = path(ROOT, 'umu', 'umu-run');
        if (!exists(local)) {
            if (exists(path(ROOT, 'umu')))
                throw new Error(`Portable UMU directory is incomplete. Inspect ${path(ROOT, 'umu')} before reinstalling.`);
            return {source: 'none', updateAvailable: false,
                message: 'Portable UMU is not installed. It will be downloaded when needed.'};
        }
        const installedVersion = readJson(path(ROOT, 'umu', '.launcher-release.json')).version ?? null;
        const release = await this.release('Open-Wine-Components/umu-launcher');
        umuAsset(release);
        return {source: 'local', release, installedVersion, latestVersion: release.tag_name,
            updateAvailable: installedVersion !== release.tag_name};
    }

    async ensureUmu(update = false, checkedRelease = null) {
        const installed = this.findProgram('umu-run');
        if (installed) {
            if (update)
                throw new Error('System UMU must be updated using its package manager.');
            return [installed];
        }
        await this.ensureDependency('python');
        const local = path(ROOT, 'umu', 'umu-run');
        if (!exists(local) && exists(path(ROOT, 'umu')))
            throw new Error(`Portable UMU directory is incomplete. Inspect ${path(ROOT, 'umu')} before reinstalling.`);
        if (!exists(local) || update) {
            this.report('Downloading portable UMU (Steam is not required)...');
            const release = checkedRelease ?? await this.release('Open-Wine-Components/umu-launcher');
            const asset = umuAsset(release);
            await this.temporary(async temp => {
                const archive = path(temp, asset.name);
                await this.downloadAsset(asset, archive);
                const staging = path(ROOT, `.umu-staging-${GLib.uuid_string_random()}`);
                const destination = path(ROOT, 'umu');
                const backup = path(ROOT, `.umu-backup-${GLib.uuid_string_random()}`);
                try {
                    await this.extractTar(archive, staging);
                    if (!exists(path(staging, 'umu', 'umu-run')))
                        throw new Error('Portable UMU entry point is missing.');
                    writeJson(path(staging, 'umu', '.launcher-release.json'), {version: release.tag_name});
                    const previous = exists(destination);
                    if (previous)
                        Gio.File.new_for_path(destination).move(Gio.File.new_for_path(backup), Gio.FileCopyFlags.NONE, null, null);
                    try {
                        Gio.File.new_for_path(path(staging, 'umu')).move(
                            Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
                    } catch (error) {
                        if (previous) {
                            try {
                                Gio.File.new_for_path(backup).move(Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
                            } catch (rollback) {
                                throw new Error(`UMU update failed: ${error.message}. Restore the previous installation from ${backup}: ${rollback.message}`);
                            }
                        }
                        throw error;
                    }
                    if (previous)
                        await this.run(['rm', '-rf', '--', backup]);
                } finally {
                    if (exists(staging))
                        await this.run(['rm', '-rf', '--', staging]);
                }
            });
        }
        return ['python3', local];
    }

    battleNetExe() {
        const folder = path(this.prefix, 'drive_c', 'Program Files (x86)', 'Battle.net');
        const direct = path(folder, 'Battle.net Launcher.exe');
        if (exists(direct))
            return direct;
        for (const child of this.children(folder).reverse()) {
            const executable = path(folder, child, 'Battle.net.exe');
            if (exists(executable))
                return executable;
        }
        return null;
    }

    archonExe() {
        const folder = path(this.prefix, 'drive_c', 'Program Files (x86)', 'archon');
        return this.children(folder).map(name => path(folder, name))
            .find(filename => /^archon.*\.exe$/i.test(GLib.path_get_basename(filename))) ?? null;
    }

    clientExe(kind) {
        if (!isWowKind(kind))
            throw new Error(`Unknown WoW edition: ${kind}`);
        if (this.settings[kind] && exists(this.settings[kind]))
            return this.settings[kind];
        const edition = kind === 'wow' ? '_retail_' : kind === 'forever' ? '_forever_' : `_${kind.slice(4)}_`;
        const root = path(this.prefix, 'drive_c', 'Program Files (x86)', 'World of Warcraft');
        const actual = this.children(root).find(name => name.toLowerCase() === edition) ?? edition;
        const folder = path(root, actual);
        return this.findWowExe(folder);
    }

    wowVariants() {
        const root = path(this.prefix, 'drive_c', 'Program Files (x86)', 'World of Warcraft');
        const kinds = new Set([
            ...Object.keys(this.settings).filter(kind => isWowKind(kind) && kind.startsWith('wow-')),
            ...this.children(root).map(editionKind).filter(kind => kind?.startsWith('wow-')),
        ]);
        return [...kinds].sort().filter(kind => this.clientExe(kind))
            .map(kind => ({kind, label: wowEditionLabel(kind), executable: this.clientExe(kind)}));
    }

    setShowTestClients(show) {
        const previous = this.settings.showTestClients;
        this.settings.showTestClients = show;
        try {
            writeJson(CONFIG, this.settings);
            this.shortcuts();
        } catch (error) {
            if (previous === undefined)
                delete this.settings.showTestClients;
            else
                this.settings.showTestClients = previous;
            writeJson(CONFIG, this.settings);
            throw error;
        }
    }

    setCompanionLaunch(enabled) {
        const settings = {...readJson(CONFIG), launchCompanions: enabled};
        writeJson(CONFIG, settings);
        this.settings = {...this.settings, ...settings};
    }

    setTrayEnabled(enabled) {
        const settings = {...readJson(CONFIG), trayEnabled: enabled};
        writeJson(CONFIG, settings);
        this.settings = {...this.settings, ...settings};
    }

    setCurseforgeMode(mode) {
        if (!this.curseforge.modes().some(option => option.id === mode))
            throw new Error('This CurseForge installation type is not supported on this distro.');
        const settings = {...readJson(CONFIG), curseforgeMode: mode};
        writeJson(CONFIG, settings);
        this.settings = {...this.settings, ...settings};
    }

    companionCurseforgeMode() {
        const modes = this.curseforge.modes();
        const selected = this.settings.curseforgeMode;
        if (selected && !modes.some(mode => mode.id === selected))
            throw new Error(`The selected CurseForge installation type is unavailable: ${selected}`);
        return selected ?? modes[0].id;
    }

    findWowExe(folder) {
        const name = this.children(folder).find(entry => /^(wow|wowclassic|wow-64|wowt|wowb|wowclassict|wowclassicb)\.exe$/i.test(entry));
        return name ? path(folder, name) : null;
    }

    async prepareLaunch(executable, args = []) {
        if (!executable || !exists(executable))
            throw new Error('Executable not found. Install the application or select its Windows .exe first.');
        const umu = await this.ensureUmu();
        await this.ensureProton();
        GLib.mkdir_with_parents(this.prefix, 0o700);
        return {
            argv: [...umu, executable, ...args],
            options: {
                logFile: launchLogFile(),
                cwd: GLib.path_get_dirname(executable),
                env: {WINEPREFIX: this.prefix, PROTONPATH: this.proton.directory, PROTON_VERB: 'run', GAMEID: 'umu-default', STORE: 'none'},
            },
        };
    }

    async execute(executable, args = []) {
        const {argv, options} = await this.prepareLaunch(executable, args);
        return this.run(argv, options);
    }

    async prepareKind(kind) {
        if (kind.startsWith('curseforge-'))
            return this.curseforge.prepareLaunch(kind.slice('curseforge-'.length));
        const executable = this.executable(kind);
        if (kind === 'battlenet' && executable) {
            this.configureArchon();
            await this.ensureBattleNetRuntime();
            const registration = this.registerBattleNetGames();
            if (registration) {
                const products = registration.products.map(product =>
                    product === 'wow' ? 'Retail' : product === 'wowf' ? 'Forever' : product);
                this.report(`Registered ${products.join(', ')} with Battle.net. Backup saved to ${registration.backup}.`);
            }
        }
        return this.prepareLaunch(executable);
    }

    async prepareBattleNetGame(kind, {openOnly = false} = {}) {
        if (!isWowKind(kind))
            throw new Error(`Unknown WoW edition: ${kind}`);
        const executable = this.battleNetExe();
        if (!executable)
            throw new Error('Install Battle.net before launching games through it.');
        this.configureArchon();
        await this.ensureBattleNetRuntime();
        if (!this.runningBattleNet().length)
            this.registerBattleNetGames();
        const code = openOnly ? null : battleNetGameCode(kind);
        return {...await this.prepareLaunch(executable, code ? [`--exec=launch ${code}`] : []), manual: !code};
    }

    registerBattleNetGames() {
        const root = path(this.prefix, 'drive_c', 'Program Files (x86)', 'World of Warcraft');
        if (!exists(path(root, '.build.info')) || !exists(path(root, '.product.db')) || !directory(path(root, 'Data')))
            return null;
        const editions = this.children(root).filter(name => editionFolder(name) &&
            this.findWowExe(path(root, name)));
        if (!editions.length)
            return null;
        const agentDatabase = path(this.prefix, 'drive_c', 'ProgramData', 'Battle.net', 'Agent', 'product.db');
        if (!exists(agentDatabase))
            return null;
        const [, agentBytes] = GLib.file_get_contents(agentDatabase);
        const [, gameBytes] = GLib.file_get_contents(path(root, '.product.db'));
        const installPath = 'C:/Program Files (x86)/World of Warcraft';
        const merged = mergeBattleNetProductDatabases(agentBytes, gameBytes, editions, installPath);
        if (!merged.changedProducts.length)
            return null;

        const processes = this.runningBattleNet();
        if (processes.length) {
            const names = [...new Set(processes.map(process => process.name))].join(', ');
            throw new Error(`Battle.net game registration was not changed because this Proton prefix is still running (${names}). Fully exit Battle.net and its Agent, then launch Battle.net again from Linux WoW Launcher.`);
        }

        const backups = path(ROOT, 'backups', 'battlenet');
        if (GLib.file_test(path(ROOT, 'backups'), GLib.FileTest.IS_SYMLINK) ||
            GLib.file_test(backups, GLib.FileTest.IS_SYMLINK))
            throw new Error('Battle.net registry backup directory must not be a symlink.');
        GLib.mkdir_with_parents(backups, 0o700);
        const backup = path(backups, `product.db-${GLib.get_real_time()}-${GLib.uuid_string_random()}.bak`);
        const databaseFile = Gio.File.new_for_path(agentDatabase);
        if (databaseFile.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) !== Gio.FileType.REGULAR)
            throw new Error('Battle.net Agent product.db is not a regular file; it was not changed.');
        try {
            databaseFile.copy(Gio.File.new_for_path(backup), Gio.FileCopyFlags.NONE, null, null);
        } catch (error) {
            throw new Error(`Could not back up Battle.net's game registry; it was not changed: ${error.message}`);
        }
        try {
            const [, backupBytes] = GLib.file_get_contents(backup);
            if (backupBytes.length !== agentBytes.length ||
                !backupBytes.every((byte, index) => byte === agentBytes[index]))
                throw new Error('The saved backup did not match the original database.');
            const activeProcesses = this.runningBattleNet();
            if (activeProcesses.length)
                throw new Error('The Battle.net Proton prefix became active before the database could be updated.');
            const [replaced] = databaseFile.replace_contents(merged.bytes, null, false, Gio.FileCreateFlags.NONE, null);
            if (!replaced)
                throw new Error('The atomic replacement did not complete.');
        } catch (error) {
            throw new Error(`Could not update Battle.net's game registry. Its previous copy is backed up at ${backup}: ${error.message}`);
        }
        return {backup, products: merged.changedProducts};
    }

    runningBattleNet() {
        if (!directory(this.prefix))
            return [];
        return this.gameProcesses.scanPrefix(this.prefix, BATTLE_NET_PROCESSES, this.battleNetProcessRoots());
    }

    battleNetProcessRoots() {
        const drive = path(this.prefix, 'drive_c');
        const launcher = path(drive, 'Program Files (x86)', 'Battle.net');
        return new Map([['agent.exe', path(drive, 'ProgramData', 'Battle.net', 'Agent')],
            ['battle.net.exe', launcher], ['battle.net launcher.exe', launcher]]);
    }

    async stopBattleNet(processes) {
        const stopped = await this.gameProcesses.stopPrefix(this.prefix, BATTLE_NET_PROCESSES,
            processes, argv => this.run(argv), this.battleNetProcessRoots());
        this.report(stopped ? 'Battle.net and its Agent were force stopped.' :
            'Battle.net already exited or changed; no processes were stopped.');
    }

    async stopWine() {
        if (!directory(this.prefix))
            throw new Error('The launcher Wine prefix is not installed.');
        const server = this.proton.directory && path(this.proton.directory, 'files', 'bin', 'wineserver');
        if (!server || !exists(server))
            throw new Error('The installed Proton Wine server was not found. Install Proton first.');
        await this.run([server, '-k'], {env: {WINEPREFIX: this.prefix}});
        this.report('The shared Wine/Proton session was force stopped. Unrelated prefixes and native Linux apps were not stopped.');
    }

    runningGames() {
        const kinds = new Set(['wow', 'forever', ...Object.keys(this.settings).filter(isWowKind),
            ...this.wowVariants().map(variant => variant.kind)]);
        const executables = new Map();
        for (const kind of kinds) {
            const executable = this.clientExe(kind);
            if (executable)
                executables.set(kind, executable);
        }
        return this.gameProcesses.scan(executables);
    }

    async stopGame(kind, processes) {
        if (!isWowKind(kind))
            throw new Error('Only WoW game processes can be force stopped.');
        const executable = this.clientExe(kind);
        if (!executable)
            throw new Error('The selected game changed. Refresh its location before stopping it.');
        const stopped = await this.gameProcesses.stop(executable, processes, argv => this.run(argv));
        this.report(stopped ? `${wowEditionLabel(kind)} force stopped. Unsaved progress may have been lost.` :
            'The game already exited or changed; no processes were stopped.');
    }

    companionExecutable(kind) {
        if (kind === 'archon')
            return this.archonExe();
        if (kind.startsWith('curseforge-')) {
            const mode = kind.slice('curseforge-'.length);
            if (!this.curseforge.modes().some(option => option.id === mode))
                throw new Error(`Unknown CurseForge installation type: ${mode}`);
            return this.curseforge.executable(mode);
        }
        throw new Error(`Unknown companion application: ${kind}`);
    }

    runningCompanion(kind) {
        const executable = this.companionExecutable(kind);
        if (!executable)
            return [];
        return kind === 'curseforge-appimage' ? this.gameProcesses.scanAppImage(executable, CURSEFORGE_APPIMAGE_PROCESSES) :
            this.gameProcesses.scan(new Map([[kind, executable]])).get(kind) ?? [];
    }

    async stopCompanion(kind, processes) {
        const executable = this.companionExecutable(kind);
        if (!executable)
            throw new Error('The selected application changed. Refresh its location before stopping it.');
        const run = argv => this.run(argv);
        const stopped = kind === 'curseforge-appimage' ?
            await this.gameProcesses.stopAppImage(executable, CURSEFORGE_APPIMAGE_PROCESSES, processes, run) :
            await this.gameProcesses.stop(executable, processes, run);
        this.report(stopped ? `${kind} force stopped.` : `${kind} already exited or changed; no processes were stopped.`);
    }

    async ensureGameForLaunch(kind, actions) {
        if (!isWowKind(kind))
            throw new Error(`Unknown WoW edition: ${kind}`);
        if (this.clientExe(kind))
            return true;
        const choice = await actions.choose(kind);
        if (choice === null) {
            this.report('Launch cancelled. No setup actions were performed.');
            return false;
        }
        if (choice === 'locate') {
            await actions.locate(kind);
            if (this.clientExe(kind))
                return true;
            this.report(`${wowEditionLabel(kind)} was not selected. Click Launch again to find its files or install it.`);
            return false;
        }
        if (choice !== 'install')
            throw new Error(`Unknown game setup action: ${choice}`);
        if (!this.battleNetExe()) {
            if (!await actions.confirmBattleNet()) {
                this.report('Launch cancelled. Battle.net installation was not authorized.');
                return false;
            }
            await this.installBattleNet();
        }
        await actions.openBattleNet();
        this.report(`In Battle.net, select ${wowEditionLabel(kind)} and install it or use Locate Game. Then click Launch again; use Find / locate if its files are outside the managed prefix.`);
        return false;
    }

    async installBattleNet(reinstall = false) {
        await this.ensureBattleNetRuntime();
        if (this.battleNetExe() && !reinstall) {
            this.shortcuts();
            this.report('Battle.net is already installed.');
            return;
        }
        await this.temporary(async temp => {
            const installer = path(temp, 'Battle.net-Setup.exe');
            await this.download('https://downloader.battle.net/download/getInstaller?os=win&installer=Battle.net-Setup.exe', installer);
            if (reinstall) {
                await this.ensureUmu();
                await this.ensureProton();
                await this.resetBattleNet();
                const client = path(this.prefix, 'drive_c', 'Program Files (x86)', 'Battle.net');
                await this.run(['rm', '-rf', '--', client]);
            }
            this.report('Complete the Battle.net installer, then close Battle.net to finish setup.');
            await this.execute(installer);
            if (!this.battleNetExe())
                throw new Error('Battle.net setup exited without installing the launcher.');
        });
        this.shortcuts();
        this.report('Battle.net installed. Use Battle.net to install World of Warcraft.');
    }

    async resetBattleNet() {
        const drive = path(this.prefix, 'drive_c');
        const folders = [
            path(drive, 'ProgramData', 'Battle.net'),
            path(drive, 'ProgramData', 'Blizzard Entertainment'),
        ];
        const client = path(drive, 'Program Files (x86)', 'Battle.net');
        for (const name of ['Battle.net.config', 'Cache', 'GPUCache', 'Logs', 'BrowserCaches'])
            folders.push(path(client, name));
        for (const user of this.children(path(drive, 'users'))) {
            for (const area of ['Local', 'LocalLow', 'Roaming']) {
                for (const name of ['Battle.net', 'Blizzard Entertainment'])
                    folders.push(path(drive, 'users', user, 'AppData', area, name));
            }
        }
        // Edit only Battle.net sections, never the entire shared-prefix registry.
        for (const name of ['user.reg', 'system.reg', 'userdef.reg']) {
            const filename = path(this.prefix, name);
            if (!exists(filename))
                continue;
            if (GLib.file_test(filename, GLib.FileTest.IS_SYMLINK))
                throw new Error(`Refusing to reset a symlinked registry file: ${filename}`);
            const [, bytes] = GLib.file_get_contents(filename);
            const original = new TextDecoder().decode(bytes);
            const reset = stripBattleNetRegistry(original);
            if (reset !== original)
                GLib.file_set_contents(filename, reset);
        }
        const prefix = await this.realPath(this.prefix);
        for (const folder of folders) {
            if (exists(folder) && !GLib.file_test(folder, GLib.FileTest.IS_SYMLINK)) {
                const target = await this.realPath(folder);
                if (!target.startsWith(`${prefix}/`))
                    throw new Error(`Refusing to reset state outside the managed prefix: ${folder}`);
            }
            await this.run(['rm', '-rf', '--', folder]);
        }
        this.report('Battle.net configuration, login state and caches reset in the managed prefix. Game files are unchanged.');
    }

    describeWowInstall(root, label = 'Selected folder', rootKind = 'wow') {
        if (!['wow', 'forever'].includes(rootKind))
            throw new Error('Unknown WoW edition.');
        if (editionFolder(GLib.path_get_basename(root)))
            root = GLib.path_get_dirname(root);
        const clients = {};
        for (const edition of this.children(root).filter(editionFolder)) {
            const kind = editionKind(edition);
            const executable = this.findWowExe(path(root, edition));
            if (executable)
                clients[kind] = executable;
        }
        if (!Object.keys(clients).length) {
            const executable = this.findWowExe(root);
            if (executable)
                clients[rootKind] = executable;
        }
        if (!Object.keys(clients).length)
            throw new Error(`No WoW client found in ${root}. Select the install root containing edition folders or a WoW executable.`);
        return {root, label, clients};
    }

    async realPath(filename) {
        if (/[\r\n\0]/.test(filename))
            throw new Error('Install paths cannot contain newlines or NUL.');
        return (await this.run(['realpath', '-e', '--', filename])).trim();
    }

    async validateWowRoot(folder) {
        const root = await this.realPath(folder);
        const owned = await this.realPath(ROOT);
        const home = await this.realPath(GLib.get_home_dir());
        const protectedNames = ['drive_c', 'pfx', 'program files', 'program files (x86)', 'games', 'faugus', 'compatdata', 'steamapps'];
        if (['/', '/tmp', '/var', '/opt', '/usr', '/mnt', '/media'].includes(root) ||
            home === root || home.startsWith(`${root}/`) || owned === root || owned.startsWith(`${root}/`) ||
            (root.startsWith(`${owned}/`) && !root.startsWith(`${owned}/games/`) && !root.startsWith(`${owned}/prefix/`)) ||
            root === this.prefix || protectedNames.includes(GLib.path_get_basename(root).toLowerCase()) ||
            exists(path(root, 'drive_c')) || exists(path(root, 'pfx')))
            throw new Error(`Refusing to modify a parent directory or Wine prefix: ${root}`);
        return root;
    }

    async discoverWowInstalls() {
        const home = GLib.get_home_dir();
        const steamRoots = new Set([
            path(home, '.local', 'share', 'Steam'), path(home, '.steam', 'steam'),
            path(home, 'snap', 'steam', 'common', '.local', 'share', 'Steam'),
            path(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
        ]);
        for (const root of [...steamRoots]) {
            for (const vdf of [path(root, 'steamapps', 'libraryfolders.vdf'), path(root, 'config', 'libraryfolders.vdf')]) {
                if (!exists(vdf))
                    continue;
                const [, bytes] = GLib.file_get_contents(vdf);
                const text = new TextDecoder().decode(bytes);
                for (const match of text.matchAll(/"(?:path|\d+)"\s+"((?:\\.|[^"\\])*)"/g)) {
                    const library = match[1].replace(/\\([\\"])/g, '$1');
                    if (GLib.path_is_absolute(library))
                        steamRoots.add(library);
                }
            }
        }
        const candidates = [];
        const inspect = (root, label) => {
            if (!directory(root))
                return;
            if (this.findWowExe(root) || this.children(root).some(name => editionFolder(name) && this.findWowExe(path(root, name))))
                candidates.push(this.describeWowInstall(root, label));
        };
        const inspectPrefix = (prefix, label) => {
            for (const location of ['Program Files (x86)', 'Program Files', 'Games', '']) {
                const parent = path(prefix, 'drive_c', location);
                for (const name of this.children(parent)) {
                    if (/^world of warcraft$/i.test(name))
                        inspect(path(parent, name), label);
                }
            }
        };
        for (const root of steamRoots) {
            const compatdata = path(root, 'steamapps', 'compatdata');
            for (const id of this.children(compatdata))
                inspectPrefix(path(compatdata, id, 'pfx'), `Steam / Proton (${id})`);
            inspect(path(root, 'steamapps', 'common', 'World of Warcraft'), 'Steam library');
        }
        for (const [base, label] of [
            [path(home, 'Faugus'), 'Faugus'],
            [path(home, 'Games'), 'UMU / Games'],
            [path(home, 'Games', 'umu'), 'UMU'],
            [path(home, '.local', 'share', 'umu'), 'UMU'],
        ]) {
            inspectPrefix(base, label);
            for (const child of this.children(base)) {
                inspectPrefix(path(base, child), label);
                inspectPrefix(path(base, child, 'pfx'), label);
                inspect(path(base, child), label);
            }
        }
        for (const kind of ['wow', 'forever', ...this.wowVariants().map(variant => variant.kind)]) {
            const executable = this.clientExe(kind);
            if (executable) {
                const folder = await this.realPath(GLib.path_get_dirname(executable));
                inspect(editionFolder(GLib.path_get_basename(folder)) ? GLib.path_get_dirname(folder) : folder, 'Current selection');
            }
        }
        const unique = new Map();
        for (const candidate of candidates) {
            const root = await this.realPath(candidate.root);
            if (!unique.has(root))
                unique.set(root, this.describeWowInstall(root, candidate.label));
        }
        return [...unique.values()];
    }

    async planWowMove(folder, rootKind = 'wow') {
        const described = this.describeWowInstall(folder, 'Selected install', rootKind);
        const source = await this.validateWowRoot(described.root);
        const install = this.describeWowInstall(source, 'Selected install', rootKind);
        for (const executable of Object.values(install.clients)) {
            const clientFolder = await this.realPath(GLib.path_get_dirname(executable));
            if (clientFolder !== source && !clientFolder.startsWith(`${source}/`))
                throw new Error('This folder contains external client symlinks. Select the actual game folder instead.');
        }
        const games = path(ROOT, 'games');
        if (GLib.file_test(games, GLib.FileTest.IS_SYMLINK))
            throw new Error('The managed games directory must not be a symlink.');
        const destination = path(games, install.clients.forever && Object.keys(install.clients).length === 1 ?
            'World of Warcraft Forever' : 'World of Warcraft');
        if (exists(destination) || GLib.file_test(destination, GLib.FileTest.IS_SYMLINK))
            throw new Error(`Destination already exists; installs are never merged or overwritten: ${destination}`);
        if (destination.startsWith(`${source}/`) || source.startsWith(`${games}/`))
            throw new Error('The install is already in managed storage or contains the destination.');
        return {...install, source, destination, rootKind};
    }

    async moveWowInstall(folder, rootKind = 'wow') {
        const plan = await this.planWowMove(folder, rootKind);
        GLib.mkdir_with_parents(GLib.path_get_dirname(plan.destination), 0o700);
        const staging = `${plan.destination}.staging-${GLib.uuid_string_random()}`;
        const sourceDevice = (await this.run(['stat', '-c', '%d', '--', plan.source])).trim();
        const destinationDevice = (await this.run(['stat', '-c', '%d', '--', GLib.path_get_dirname(plan.destination)])).trim();
        const sameDevice = sourceDevice === destinationDevice;
        this.report(`Moving ${plan.source} to ${plan.destination}. Large installs may take time.`);
        if (sameDevice) {
            await this.run(['mv', '-T', '--no-clobber', '--', plan.source, plan.destination]);
            if (exists(plan.source))
                throw new Error('The destination appeared during the move; no files were overwritten.');
        } else {
            await this.copyWowTree(plan, staging, rootKind);
        }
        const previous = {...this.settings};
        try {
            this.setClients(this.describeWowInstall(plan.destination, 'Moved install', rootKind).clients);
        } catch (error) {
            this.settings = previous;
            writeJson(CONFIG, previous);
            if (sameDevice)
                await this.run(['mv', '-T', '--no-clobber', '--', plan.destination, plan.source]);
            else
                await this.run(['rm', '-rf', '--', plan.destination]);
            throw error;
        }
        if (!sameDevice)
            await this.run(['rm', '-rf', '--', plan.source]);
        Gio.File.new_for_path(plan.source).make_symbolic_link(plan.destination, null);
        this.shortcuts();
        this.report(`WoW moved to ${plan.destination}. A symlink remains at ${plan.source}. In Battle.net, use Locate Game if it asks for the install location.`);
        return plan;
    }

    async copyWowTree(plan, staging, rootKind, find = null) {
        try {
            if (find) {
                GLib.mkdir_with_parents(staging, 0o700);
                // A nonrecursive file list prevents tar from reading skipped symlink targets.
                await this.run(['bash', '-o', 'pipefail', '-c',
                    '"$1" . -type l -prune -o -print0 | tar --create --sparse --no-recursion --null --files-from=- | tar --extract --no-same-owner --directory="$2"',
                    'wow-copy', find, staging], {cwd: plan.source});
                await this.checkWowCopyLinks(staging, find);
            } else {
                await this.run(['cp', '-a', '--reflink=auto', '--', plan.source, staging]);
            }
            this.describeWowInstall(staging, 'Copied install', rootKind);
            await this.run(['mv', '-T', '--no-clobber', '--', staging, plan.destination]);
            if (exists(staging))
                throw new Error('The destination appeared during the copy; the source is unchanged.');
        } finally {
            if (exists(staging))
                await this.run(['rm', '-rf', '--', staging]);
        }
    }

    async checkWowCopyLinks(folder, find, skipSettings = false) {
        const prune = skipSettings ?
            ['(', '-iname', 'Interface', '-o', '-iname', 'WTF', ')', '-prune', '-o'] : [];
        if ((await this.run([find, folder, ...prune, '-type', 'l', '-print', '-quit'])).length)
            throw new Error('This install contains symbolic links. Copying it could leave the new install dependent on the original; use an install without links.');
    }

    async copyWowInstall(folder, rootKind = 'wow') {
        const find = this.findProgram('find');
        if (!find)
            throw new Error('Copying WoW safely requires find. Install findutils and retry.');
        const plan = await this.planWowMove(folder, rootKind);
        await this.checkWowCopyLinks(plan.source, find, true);
        GLib.mkdir_with_parents(GLib.path_get_dirname(plan.destination), 0o700);
        const staging = `${plan.destination}.staging-${GLib.uuid_string_random()}`;
        this.report(`Copying ${plan.source} to ${plan.destination}. Symlinks in Interface and WTF will be skipped. Large installs may take time.`);
        await this.copyWowTree(plan, staging, rootKind, find);
        try {
            this.setClients(this.describeWowInstall(plan.destination, 'Copied install', rootKind).clients);
        } catch (error) {
            await this.run(['rm', '-rf', '--', plan.destination]);
            throw error;
        }
        this.report(`WoW copied to ${plan.destination}. The original files were not moved or deleted. In Battle.net, use Locate Game if needed.`);
        return plan;
    }

    async wowInstallRoot(kind) {
        const executable = this.clientExe(kind);
        if (!executable)
            throw new Error('Select or install this WoW client first.');
        const clientFolder = await this.realPath(GLib.path_get_dirname(executable));
        const folder = editionFolder(GLib.path_get_basename(clientFolder)) ?
            GLib.path_get_dirname(clientFolder) : clientFolder;
        const root = await this.validateWowRoot(folder);
        this.describeWowInstall(root);
        return root;
    }

    async deleteWowFiles(kind, confirmedRoot) {
        const root = await this.wowInstallRoot(kind);
        if (confirmedRoot !== root)
            throw new Error('The selected install changed. Confirm its location again before deleting.');
        await this.run(['rm', '-rf', '--', root]);
        for (const selected of Object.keys(this.settings).filter(isWowKind)) {
            const selectedExe = this.settings[selected];
            if (selectedExe && !exists(selectedExe))
                delete this.settings[selected];
        }
        writeJson(CONFIG, this.settings);
        this.shortcuts();
        this.report(`Deleted all game files in ${root}. Settings backups outside the install are preserved.`);
    }

    async backupWowSettings(kind) {
        const executable = this.clientExe(kind);
        if (!executable)
            throw new Error('Select or install this WoW client first.');
        const folder = await this.realPath(GLib.path_get_dirname(executable));
        const folders = ['WTF', 'Interface'].filter(name => directory(path(folder, name)));
        if (!folders.length)
            throw new Error('No WTF or Interface settings folders exist for this client.');
        const backup = path(ROOT, 'backups', `wow-${kind}-${GLib.uuid_string_random()}`);
        GLib.mkdir_with_parents(backup, 0o700);
        for (const name of folders) {
            if (GLib.file_test(path(folder, name), GLib.FileTest.IS_SYMLINK))
                throw new Error(`Resolve the ${name} folder symlink before backing up settings.`);
            await this.run(['cp', '-a', '--', path(folder, name), path(backup, name)]);
        }
        writeJson(path(backup, 'manifest.json'), {kind, source: folder, createdAt: new Date().toISOString(), folders});
        this.report(`WoW settings and addons backed up to ${backup}.`);
        return backup;
    }

    settingsBackups(kind) {
        return this.children(path(ROOT, 'backups')).map(name => {
            const folder = path(ROOT, 'backups', name);
            return {...readJson(path(folder, 'manifest.json')), folder};
        }).filter(backup => backup.kind === kind && Array.isArray(backup.folders) && typeof backup.createdAt === 'string')
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    async restoreWowSettings(kind, backup) {
        if (!this.settingsBackups(kind).some(entry => entry.folder === backup))
            throw new Error('Select a settings backup belonging to this client.');
        const manifest = readJson(path(backup, 'manifest.json'));
        if (!manifest.folders.length || manifest.folders.some(name => !['WTF', 'Interface'].includes(name)))
            throw new Error('Invalid settings backup manifest.');
        const executable = this.clientExe(kind);
        if (!executable)
            throw new Error('Select or install this WoW client first.');
        const folder = await this.realPath(GLib.path_get_dirname(executable));
        if (['WTF', 'Interface'].some(name => directory(path(folder, name))))
            await this.backupWowSettings(kind);
        const staging = path(folder, `.lwl-restore-${GLib.uuid_string_random()}`);
        GLib.mkdir_with_parents(path(staging, 'previous'), 0o700);
        const replaced = [];
        const saved = [];
        let cleanup = false;
        try {
            for (const name of manifest.folders) {
                if (!directory(path(backup, name)) || GLib.file_test(path(backup, name), GLib.FileTest.IS_SYMLINK))
                    throw new Error(`Settings backup is missing a real ${name} folder.`);
                await this.run(['cp', '-a', '--', path(backup, name), path(staging, name)]);
            }
            for (const name of manifest.folders) {
                if (exists(path(folder, name))) {
                    await this.run(['mv', '-T', '--', path(folder, name), path(staging, 'previous', name)]);
                    saved.push(name);
                }
                await this.run(['mv', '-T', '--', path(staging, name), path(folder, name)]);
                replaced.push(name);
            }
            cleanup = true;
        } catch (error) {
            try {
                for (const name of replaced)
                    await this.run(['rm', '-rf', '--', path(folder, name)]);
                for (const name of saved)
                    await this.run(['mv', '-T', '--', path(staging, 'previous', name), path(folder, name)]);
                cleanup = true;
            } catch (rollbackError) {
                throw new Error(`${error.message}; rollback failed: ${rollbackError.message}. Recover original settings from ${staging}.`);
            }
            throw error;
        } finally {
            if (cleanup)
                await this.run(['rm', '-rf', '--', staging]);
        }
        this.report('WoW settings restored. Previous settings were backed up before replacement.');
    }

    async installArchon(reinstall = false) {
        if (this.runningCompanion('archon').length)
            throw new Error('Close Archon before installing or reinstalling it.');
        const sevenZip = await this.ensureDependency('7zip');
        await this.ensureUmu();
        await this.ensureProton();
        const release = await this.release('RPGLogs/Uploaders-archon');
        const asset = selectAsset(release, 'archon');
        const destination = path(this.prefix, 'drive_c', 'Program Files (x86)', 'archon');
        const versionFile = path(ROOT, 'archon.json');
        if (reinstall || readJson(versionFile).version !== release.tag_name || !this.archonExe()) {
            await this.temporary(async temp => {
                const installer = path(temp, asset.name);
                await this.downloadAsset(asset, installer);
                await this.run([sevenZip, 'x', installer, `-o${path(temp, 'outer')}`, '-y']);
                const inner = path(temp, 'outer', '$PLUGINSDIR', 'app-64.7z');
                if (!exists(inner))
                    throw new Error('Archon installer layout changed: app-64.7z is missing.');
                GLib.mkdir_with_parents(GLib.path_get_dirname(destination), 0o700);
                const staging = `${destination}.staging-${GLib.uuid_string_random()}`;
                const backup = `${destination}.backup-${GLib.uuid_string_random()}`;
                try {
                    await this.run([sevenZip, 'x', inner, `-o${staging}`, '-y']);
                    if (!this.children(staging).some(name => /^archon.*\.exe$/i.test(name)))
                        throw new Error('No Archon Windows executable in extracted application.');
                    if (this.runningCompanion('archon').length)
                        throw new Error('Close Archon before replacing it.');
                    if (exists(destination))
                        Gio.File.new_for_path(destination).move(Gio.File.new_for_path(backup), Gio.FileCopyFlags.NONE, null, null);
                    try {
                        Gio.File.new_for_path(staging).move(Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
                    } catch (error) {
                        if (exists(backup))
                            Gio.File.new_for_path(backup).move(Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
                        throw error;
                    }
                    writeJson(versionFile, {version: release.tag_name});
                    if (exists(backup))
                        await this.run(['rm', '-rf', '--', backup]);
                } finally {
                    if (exists(staging))
                        await this.run(['rm', '-rf', '--', staging]);
                }
            });
        }
        this.configureArchon();
        this.shortcuts();
        this.report('Windows Archon installed. WoW folders are exposed at its default C: locations. Existing Archon path overrides must be changed in Archon Settings.');
    }

    async uninstallArchon() {
        if (this.runningCompanion('archon').length)
            throw new Error('Close Archon before uninstalling it.');
        const folder = path(this.prefix, 'drive_c', 'Program Files (x86)', 'archon');
        if (!directory(folder) || GLib.file_test(folder, GLib.FileTest.IS_SYMLINK))
            throw new Error('The managed Archon folder is missing or is a symbolic link.');
        const resolved = await this.realPath(folder);
        const prefix = await this.realPath(this.prefix);
        if (resolved !== path(prefix, 'drive_c', 'Program Files (x86)', 'archon') ||
            this.uninstallMounts().some(mount => mount === resolved || mount.startsWith(`${resolved}/`)))
            throw new Error('Refusing to remove an Archon folder outside the managed prefix or containing a mount.');
        await this.run(['rm', '-rf', '--one-file-system', '--', folder]);
        const version = Gio.File.new_for_path(path(ROOT, 'archon.json'));
        if (version.query_exists(null))
            version.delete(null);
        this.shortcuts();
        this.report('Archon uninstalled. Its user settings were kept.');
    }

    configureArchon() {
        // Battle.net and Archon discover the full shared install at this C: path.
        const rootLink = path(this.prefix, 'drive_c', 'Program Files (x86)', 'World of Warcraft');
        const operations = [];
        const kinds = new Set(['wow', 'forever', ...Object.keys(this.settings).filter(isWowKind),
            ...this.wowVariants().map(variant => variant.kind)]);
        const clients = [...kinds].map(kind => this.clientExe(kind)).filter(Boolean);
        const roots = new Map();
        for (const executable of clients) {
            const folder = GLib.path_get_dirname(executable);
            const root = editionFolder(GLib.path_get_basename(folder)) ? GLib.path_get_dirname(folder) : folder;
            const identity = fileIdentity(root);
            if (!roots.has(identity))
                roots.set(identity, root);
        }
        const sharedRoot = roots.size === 1 ? roots.values().next().value : null;
        const hasSharedInstall = sharedRoot && exists(path(sharedRoot, '.build.info')) &&
            directory(path(sharedRoot, 'Data'));
        const rootFile = Gio.File.new_for_path(rootLink);
        let rootOperation = null;
        if (hasSharedInstall && sharedRoot !== rootLink &&
            !(exists(rootLink) && fileIdentity(rootLink) === fileIdentity(sharedRoot))) {
            const type = rootFile.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            if (type === Gio.FileType.SYMBOLIC_LINK) {
                const previous = rootFile.query_info('standard::symlink-target',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target();
                if (previous !== sharedRoot) {
                    if (!exists(path(previous, '.build.info')) || !directory(path(previous, 'Data')))
                        throw new Error(`Will not replace an unrelated WoW link: ${rootLink}`);
                    rootOperation = {file: rootFile, link: rootLink, target: sharedRoot, previous};
                }
            } else if (type === Gio.FileType.DIRECTORY) {
                const expected = new Map(clients.map(executable => {
                    const folder = GLib.path_get_dirname(executable);
                    if (!editionFolder(GLib.path_get_basename(folder)))
                        return [null, null];
                    return [GLib.path_get_basename(folder), folder];
                }).filter(([name]) => name));
                const previousLinks = [];
                for (const name of this.children(rootLink)) {
                    const child = path(rootLink, name);
                    if (Gio.File.new_for_path(child).query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) !==
                        Gio.FileType.SYMBOLIC_LINK || !expected.has(name)) {
                        throw new Error(`Will not replace an existing WoW folder containing user files: ${rootLink}`);
                    }
                    const target = Gio.File.new_for_path(child)
                        .query_info('standard::symlink-target', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
                        .get_symlink_target();
                    if (target !== expected.get(name))
                        throw new Error(`Will not replace an unrelated WoW client link: ${child}`);
                    previousLinks.push([name, target]);
                }
                rootOperation = {file: rootFile, link: rootLink, target: sharedRoot, previousLinks};
            } else if (type !== Gio.FileType.UNKNOWN) {
                throw new Error(`Will not replace a non-directory WoW path: ${rootLink}`);
            } else {
                rootOperation = {file: rootFile, link: rootLink, target: sharedRoot};
            }
        } else if (!hasSharedInstall) {
            for (const [kind, executable] of [['wow', this.clientExe('wow')], ['forever', this.clientExe('forever')]]) {
                if (!executable)
                    continue;
                const target = GLib.path_get_dirname(executable);
                const link = path(rootLink, kind === 'wow' ? '_retail_' : '_forever_');
                if (target === link || (directory(link) && fileIdentity(target) === fileIdentity(link)))
                    continue;
                const file = Gio.File.new_for_path(link);
                let previous = null;
                if (file.query_exists(null) || GLib.file_test(link, GLib.FileTest.IS_SYMLINK)) {
                    if (!GLib.file_test(link, GLib.FileTest.IS_SYMLINK))
                        throw new Error(`Will not replace an existing WoW folder: ${link}`);
                    previous = file.query_info('standard::symlink-target',
                        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_symlink_target();
                }
                operations.push({file, link, target, previous});
            }
        }
        const applied = [];
        const undoRoot = () => {
            if (GLib.file_test(rootLink, GLib.FileTest.IS_SYMLINK))
                rootFile.delete(null);
            if (rootOperation.previousLinks) {
                GLib.mkdir_with_parents(rootLink, 0o700);
                for (const [name, target] of rootOperation.previousLinks)
                    Gio.File.new_for_path(path(rootLink, name)).make_symbolic_link(target, null);
            } else if (rootOperation.previous !== undefined) {
                rootFile.make_symbolic_link(rootOperation.previous, null);
            }
        };
        const rollback = () => {
            for (const operation of [...applied].reverse()) {
                if (operation === rootOperation) {
                    undoRoot();
                    continue;
                }
                if (GLib.file_test(operation.link, GLib.FileTest.IS_SYMLINK))
                    operation.file.delete(null);
                if (operation.previous !== null)
                    operation.file.make_symbolic_link(operation.previous, null);
            }
        };
        try {
            if (rootOperation) {
                applied.push(rootOperation);
                GLib.mkdir_with_parents(GLib.path_get_dirname(rootLink), 0o700);
                if (rootOperation.previousLinks) {
                    for (const [name] of rootOperation.previousLinks)
                        Gio.File.new_for_path(path(rootLink, name)).delete(null);
                    rootFile.delete(null);
                } else if (rootOperation.previous !== undefined) {
                    rootFile.delete(null);
                }
                rootFile.make_symbolic_link(rootOperation.target, null);
            }
            for (const operation of operations) {
                GLib.mkdir_with_parents(GLib.path_get_dirname(operation.link), 0o700);
                applied.push(operation);
                if (operation.previous !== null)
                    operation.file.delete(null);
                operation.file.make_symbolic_link(operation.target, null);
            }
        } catch (error) {
            rollback();
            throw error;
        }
        return rollback;
    }

    setClient(kind, executable) {
        this.setClients({[kind]: executable});
    }

    setCurseforgeWindows(executable) {
        const file = Gio.File.new_for_path(executable);
        const prefix = Gio.File.new_for_path(this.prefix);
        if (!GLib.path_is_absolute(executable) || !file.has_prefix(prefix) ||
            !/^curseforge\.exe$/i.test(GLib.path_get_basename(executable)) || !exists(executable) || directory(executable))
            throw new Error('Select CurseForge.exe inside the launcher Wine prefix.');
        this.settings.curseforgeWindows = executable;
        writeJson(CONFIG, this.settings);
        this.shortcuts();
    }

    clearCurseforgeWindows(executable) {
        const settings = readJson(CONFIG);
        if (settings.curseforgeWindows === executable) {
            delete settings.curseforgeWindows;
            writeJson(CONFIG, settings);
        }
        this.settings = {...this.settings, ...settings};
        if (!('curseforgeWindows' in settings))
            delete this.settings.curseforgeWindows;
    }

    setClients(clients) {
        for (const [kind, executable] of Object.entries(clients)) {
            if (!isWowKind(kind) || !GLib.path_is_absolute(executable) ||
                !/\.exe$/i.test(executable) || !exists(executable) || directory(executable))
                throw new Error('Select an existing Windows .exe using an absolute path.');
        }
        const previous = {...this.settings};
        Object.assign(this.settings, clients);
        let rollback;
        let saved = false;
        try {
            rollback = this.configureArchon();
            writeJson(CONFIG, this.settings);
            saved = true;
            this.shortcuts();
        } catch (error) {
            this.settings = previous;
            if (rollback)
                rollback();
            if (saved)
                writeJson(CONFIG, previous);
            throw error;
        }
    }

    executable(kind) {
        switch (kind) {
        case 'battlenet': return this.battleNetExe();
        case 'archon': return this.archonExe();
        case 'wow':
        case 'forever': return this.clientExe(kind);
        default:
            if (kind.startsWith('curseforge-'))
                return this.curseforge.executable(kind.slice('curseforge-'.length));
            if (isWowKind(kind))
                return this.clientExe(kind);
            throw new Error(`Unknown application: ${kind}`);
        }
    }

    umuRuntimeRoot() {
        const override = GLib.getenv('UMU_FOLDERS_PATH');
        const flatpak = GLib.getenv('container') === 'flatpak';
        const base = override !== null ? override : flatpak ?
            (GLib.getenv('HOST_XDG_DATA_HOME') || path(GLib.get_home_dir(), '.local', 'share')) :
            GLib.get_user_data_dir();
        if (!base || !GLib.path_is_absolute(base))
            throw new Error('UMU runtime location must be an absolute path.');
        return path(base, 'umu');
    }

    uninstallTargets(removeData, removeRuntime) {
        const data = GLib.get_user_data_dir();
        const applications = path(data, 'applications');
        const config = path(GLib.get_user_config_dir(), 'linux-wow-launcher');
        const icons = path(data, 'icons', 'hicolor', 'scalable', 'apps');
        const dataTargets = [];
        if (removeData) {
            dataTargets.push(...['proton', 'umu', 'prefix', 'games', 'backups', 'curseforge', 'proton.json', 'archon.json']
                .map(name => path(ROOT, name)));
            dataTargets.push(...this.children(ROOT)
                .filter(name => /^\.umu-(?:staging|backup)-[0-9a-f-]{36}$/.test(name))
                .map(name => path(ROOT, name)));
            dataTargets.push(path(config, 'settings.json'), path(config, 'update-schedule.json'));
        }
        if (removeRuntime)
            dataTargets.push(...['steamrt2', 'steamrt3', 'steamrt4', 'steamrt4-arm64']
                .map(name => path(this.umuRuntimeRoot(), name)));
        const appTargets = [
            ...['', '.battlenet', '.wow', '.forever', '.archon', '.curseforge-native', '.curseforge-appimage', '.curseforge-windows']
                .map(suffix => path(applications, `${APP_ID}${suffix}.desktop`)),
            ...this.children(applications).filter(name => name.startsWith(`${APP_ID}.wow-`) && /^[-a-z0-9_.]+\.desktop$/i.test(name))
                .map(name => path(applications, name)),
            path(icons, `${APP_ID}.svg`),
            ...this.children(icons).filter(name => name.startsWith(`${APP_ID}-`) &&
                /^[a-f0-9]{12}\.svg$/.test(name.slice(APP_ID.length + 1))).map(name => path(icons, name)),
            path(ROOT, 'shortcut-icons'),
            this.bin,
            path(ROOT, 'app'),
        ];
        return {dataTargets, appTargets};
    }

    uninstallMounts() {
        const [, bytes] = GLib.file_get_contents('/proc/self/mountinfo');
        return new TextDecoder().decode(bytes).split('\n').filter(Boolean).map(line => {
            const mount = line.split(' ')[4];
            if (!mount)
                throw new Error('Cannot inspect mounted filesystems safely.');
            return mount.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
        });
    }

    async uninstall(removeData, removeRuntime) {
        const config = path(GLib.get_user_config_dir(), 'linux-wow-launcher');
        if (GLib.file_test(ROOT, GLib.FileTest.IS_SYMLINK) ||
            (removeData && GLib.file_test(config, GLib.FileTest.IS_SYMLINK)) ||
            (removeRuntime && GLib.file_test(this.umuRuntimeRoot(), GLib.FileTest.IS_SYMLINK)))
            throw new Error('Refusing to uninstall through a symlinked launcher data, configuration or UMU runtime directory.');
        const {dataTargets, appTargets} = this.uninstallTargets(removeData, removeRuntime);
        const mounts = this.uninstallMounts();
        for (const target of [...dataTargets, ...appTargets]) {
            if (directory(target) && !GLib.file_test(target, GLib.FileTest.IS_SYMLINK)) {
                const resolved = await this.realPath(target);
                if (mounts.some(mount => mount === resolved || mount.startsWith(`${resolved}/`)))
                    throw new Error(`Refusing to remove ${target}: it contains a mounted filesystem. Unmount it first.`);
            }
        }
        this.report('Removing the selected launcher files...');
        if (dataTargets.length)
            await this.run(['rm', '-rf', '--one-file-system', '--', ...dataTargets]);
        await this.run(['rm', '-rf', '--one-file-system', '--', ...appTargets]);
    }

    recreateShortcuts() {
        installLauncherDesktop(this.bin);
        const warnings = this.shortcuts();
        this.report(warnings.length ?
            `Desktop entries recreated, but some icons could not be read: ${warnings.join('; ')}` :
            'Launcher and installed-client desktop entries and icons recreated.');
    }

    cachedIcon(kind) {
        const name = this.iconCache[kind];
        if (name === undefined)
            return null;
        if (typeof name !== 'string' || !name.startsWith(`${kind}-`) ||
            !/^[a-z0-9_-]+-[a-f0-9]{12}\.png$/.test(name))
            throw new Error(`Invalid cached icon entry for ${kind}.`);
        const filename = path(ROOT, 'shortcut-icons', name);
        return exists(filename) ? filename : null;
    }

    applicationIcon(kind) {
        return bundledIcon(kind) ?? this.cachedIcon(kind);
    }

    cacheIcon(kind, pixbuf) {
        if (typeof kind !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(kind))
            throw new Error(`Invalid icon cache kind: ${kind}`);
        const [, png] = pixbuf.save_to_bufferv('png', [], []);
        const digest = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, png);
        const folder = path(ROOT, 'shortcut-icons');
        GLib.mkdir_with_parents(folder, 0o755);
        const name = `${kind}-${digest.slice(0, 12)}.png`;
        const filename = path(folder, name);
        GLib.file_set_contents(filename, png);
        this.iconCache[kind] = name;
        return filename;
    }

    shortcuts() {
        const applications = path(GLib.get_user_data_dir(), 'applications');
        GLib.mkdir_with_parents(applications, 0o755);
        const iconName = installVersionedIcon();
        const icon = path(GLib.get_user_data_dir(), 'icons', 'hicolor', 'scalable', 'apps', `${iconName}.svg`);
        const warnings = [];
        const labels = {battlenet: 'Battle.net', wow: 'World of Warcraft', forever: 'World of Warcraft Forever', archon: 'Archon'};
        const curseforgeModes = this.curseforge.modes();
        for (const mode of curseforgeModes)
            labels[`curseforge-${mode.id}`] = `CurseForge (${mode.label})`;
        const showTestClients = readJson(CONFIG).showTestClients === true;
        for (const variant of this.wowVariants()) {
            if (showTestClients || !isWowTestClient(variant.kind, variant.executable))
                labels[variant.kind] = variant.label;
        }
        for (const name of this.children(applications)) {
            const prefix = `${APP_ID}.wow-`;
            if (name.startsWith(prefix) && name.endsWith('.desktop')) {
                const kind = name.slice(APP_ID.length + 1, -'.desktop'.length);
                if (isWowKind(kind) && !labels[kind])
                    Gio.File.new_for_path(path(applications, name)).delete(null);
            }
        }
        for (const [kind, label] of Object.entries(labels)) {
            const executable = this.executable(kind);
            if (!executable) {
                const filename = path(applications, `${APP_ID}.${kind}.desktop`);
                if (exists(filename))
                    Gio.File.new_for_path(filename).delete(null);
                continue;
            }
            let shortcutIcon = icon;
            try {
                const bundled = bundledIcon(kind);
                if (bundled) {
                    shortcutIcon = bundled;
                } else if (isWowKind(kind)) {
                    const bytes = extractWindowsIcon(executable);
                    if (!bytes)
                        throw new Error('No Windows icon resource found');
                    shortcutIcon = this.cacheIcon(kind, decodeWindowsIcon(bytes));
                }
            } catch (error) {
                warnings.push(`${label}: ${error.message}`);
                shortcutIcon = kind === 'battlenet' ? 'applications-internet' :
                    isWowKind(kind) ? 'applications-games' : icon;
            }
            shortcutIcon = desktopValue(shortcutIcon);
            const content = `[Desktop Entry]\nType=Application\nName=${label}\nExec=/usr/bin/env ${desktopQuote(this.bin)} --launch ${kind}\nIcon=${shortcutIcon}\nTerminal=false\nCategories=Game;\n`;
            GLib.file_set_contents(path(applications, `${APP_ID}.${kind}.desktop`), content);
        }
        writeJson(path(ROOT, 'shortcut-icons', 'icons.json'), this.iconCache);
        if (warnings.length)
            console.error(`Could not read some shortcut icons: ${warnings.join('; ')}`);
        return warnings;
    }
}
