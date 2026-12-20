import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const path = (...parts) => GLib.build_filenamev(parts);
const exists = filename => GLib.file_test(filename, GLib.FileTest.EXISTS);
const versionPattern = /^v[0-9A-Za-z][0-9A-Za-z._+-]*$/;

export function readVersion(filename) {
    if (!exists(filename))
        return null;
    const [, bytes] = GLib.file_get_contents(filename);
    const version = new TextDecoder().decode(bytes).trim();
    if (!versionPattern.test(version))
        throw new Error('Launcher version information is invalid.');
    return version;
}

function updateAvailable(installed, latest) {
    const currentNumber = installed?.match(/^v([1-9][0-9]*)$/)?.[1];
    const latestNumber = latest.match(/^v([1-9][0-9]*)$/)?.[1];
    if (currentNumber && latestNumber)
        return latestNumber.length > currentNumber.length ||
            (latestNumber.length === currentNumber.length && latestNumber > currentNumber);
    return installed !== latest;
}

export class SelfUpdate {
    constructor(launcher, root, installDesktop) {
        this.launcher = launcher;
        this.root = root;
        this.installDesktop = installDesktop;
    }

    installedVersion() {
        return readVersion(path(this.root, 'app', 'VERSION'));
    }

    asset(release) {
        if (!versionPattern.test(release.tag_name ?? ''))
            throw new Error('Launcher release has an invalid version tag.');
        const assets = release.assets?.filter(asset => asset.name === 'linux-wow-launcher.tar.gz') ?? [];
        if (assets.length !== 1 || !assets[0].browser_download_url?.startsWith(
            'https://github.com/Slackwise/linux-wow-launcher/releases/download/') ||
            !/^sha256:[a-f0-9]{64}$/.test(assets[0].digest ?? ''))
            throw new Error('Launcher release archive or its published SHA-256 digest is missing or invalid.');
        return assets[0];
    }

    async check() {
        const release = await this.launcher.release('Slackwise/linux-wow-launcher');
        this.asset(release);
        const installedVersion = this.installedVersion();
        return {release, installedVersion, latestVersion: release.tag_name,
            updateAvailable: updateAvailable(installedVersion, release.tag_name)};
    }

    async install(release) {
        const asset = this.asset(release);
        const app = path(this.root, 'app');
        const bin = this.launcher.bin;
        if (!exists(path(app, 'src', 'main.js')) || !exists(bin) ||
            [this.root, app, bin].some(filename => GLib.file_test(filename, GLib.FileTest.IS_SYMLINK)))
            throw new Error('A regular user-local launcher installation is required to update. Reinstall it first.');
        await this.launcher.temporary(async temp => {
            const archive = path(temp, asset.name);
            await this.launcher.downloadAsset(asset, archive);
            const extracted = path(temp, 'extracted');
            await this.launcher.extractTar(archive, extracted);
            const source = path(extracted, 'linux-wow-launcher');
            for (const filename of ['src/main.js', 'src/core.js', 'src/diagnostics.js', 'src/distros/index.js',
                'bin/linux-wow-launcher', 'data/io.github.Slackwise.LinuxWoWLauncher.svg',
                'data/proton.png', 'data/ATTRIBUTION.txt', 'data/umu.svg', 'data/nvidia.svg',
                'data/battlenet.png', 'data/archon.png', 'data/wow-retail.png', 'data/wow-forever.png', 'data/wow-classic.png',
                'LICENSE', 'VERSION']) {
                if (!exists(path(source, filename)))
                    throw new Error(`Launcher release is incomplete: ${filename}`);
            }
            const [, bytes] = GLib.file_get_contents(path(source, 'VERSION'));
            if (new TextDecoder().decode(bytes).trim() !== release.tag_name)
                throw new Error('Launcher archive version does not match the checked release.');
            const id = GLib.uuid_string_random();
            const stage = path(this.root, `.app-update-${id}`);
            const backup = path(this.root, `.app-backup-${id}`);
            const binStage = `${bin}.update-${id}`;
            const binBackup = `${bin}.backup-${id}`;
            let appSaved = false;
            let binSaved = false;
            let appPublished = false;
            let binPublished = false;
            const move = (from, to) => Gio.File.new_for_path(from).move(Gio.File.new_for_path(to), Gio.FileCopyFlags.NONE, null, null);
            try {
                GLib.mkdir_with_parents(stage, 0o700);
                await this.launcher.run(['cp', '-a', '--', path(source, 'src'), path(source, 'data'),
                    path(source, 'LICENSE'), path(source, 'VERSION'), stage]);
                await this.launcher.run(['install', '-m', '755', '--', path(source, 'bin', 'linux-wow-launcher'), binStage]);
                move(app, backup);
                appSaved = true;
                move(bin, binBackup);
                binSaved = true;
                move(stage, app);
                appPublished = true;
                move(binStage, bin);
                binPublished = true;
                this.installDesktop(bin);
            } catch (error) {
                try {
                    if (binPublished)
                        await this.launcher.run(['rm', '-f', '--', bin]);
                    if (appPublished)
                        await this.launcher.run(['rm', '-rf', '--', app]);
                    if (appSaved)
                        move(backup, app);
                    if (binSaved)
                        move(binBackup, bin);
                } catch (rollback) {
                    throw new Error(`Launcher update failed: ${error.message}. Restore backups at ${backup} and ${binBackup}: ${rollback.message}`);
                }
                throw error;
            } finally {
                await this.launcher.run(['rm', '-rf', '--', stage, binStage]);
            }
            await this.launcher.run(['rm', '-rf', '--', backup, binBackup]);
        });
    }
}
