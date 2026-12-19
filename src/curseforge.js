import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {authorization} from './system.js';

const vendor = 'https://curseforge.overwolf.com/downloads';
const exists = filename => GLib.file_test(filename, GLib.FileTest.EXISTS);
const path = (...parts) => GLib.build_filenamev(parts);

export class CurseForge {
    constructor(launcher, root) {
        this.launcher = launcher;
        this.root = root;
    }

    modes() {
        const modes = [];
        if (this.launcher.distro()?.curseforgeNativeExecutable)
            modes.push({id: 'native', label: 'Linux package (system)'});
        modes.push({id: 'appimage', label: 'Linux AppImage (user-local)'});
        modes.push({id: 'windows', label: 'Windows via Proton'});
        return modes;
    }

    nativeIcon() {
        for (const size of [512, 256, 128, 64, 48, 32, 24, 16]) {
            for (const directory of GLib.get_system_data_dirs()) {
                const filename = path(directory, 'icons', 'hicolor', `${size}x${size}`, 'apps', 'curseforge.png');
                if (exists(filename))
                    return filename;
            }
        }
        return null;
    }

    executable(mode) {
        if (mode === 'native')
            return this.launcher.distro()?.curseforgeNativeExecutable?.() ?? null;
        if (mode === 'appimage') {
            const executable = path(this.root, 'curseforge', 'CurseForge.AppImage');
            return exists(executable) ? executable : null;
        }
        if (mode === 'windows') {
            const selected = this.launcher.settings.curseforgeWindows;
            if (selected && exists(selected))
                return selected;
            const users = path(this.launcher.prefix, 'drive_c', 'users');
            for (const user of this.launcher.children(users)) {
                const programs = path(users, user, 'AppData', 'Local', 'Programs');
                for (const folder of this.launcher.children(programs)) {
                    if (!/^curseforge(?:[ -].*)?$/i.test(folder))
                        continue;
                    const base = path(programs, folder);
                    const exe = this.launcher.children(base).find(name => /^curseforge\.exe$/i.test(name));
                    if (exe)
                        return path(base, exe);
                }
            }
            return null;
        }
        throw new Error(`Unknown CurseForge installation type: ${mode}`);
    }

    verifyHeader(filename, expected) {
        const stream = Gio.File.new_for_path(filename).read(null);
        let bytes;
        try {
            bytes = stream.read_bytes(12, null).get_data();
        } finally {
            stream.close(null);
        }
        if (!expected.every(([offset, value]) => bytes[offset] === value))
            throw new Error('The downloaded CurseForge file has an unexpected format.');
    }

    async install(mode, reinstall = false) {
        if (!this.modes().some(option => option.id === mode))
            throw new Error('This CurseForge installation type is not supported on this distro.');
        if (this.launcher.runningCompanion(`curseforge-${mode}`).length)
            throw new Error('Close the selected CurseForge version before installing or reinstalling it.');
        if (this.executable(mode) && !reinstall) {
            this.launcher.report('CurseForge is already installed for this selection.');
            return;
        }
        if (mode === 'native') {
            const adapter = this.launcher.distro();
            const authorize = authorization(this.launcher);
            if (!authorize)
                throw new Error('System authorization is unavailable. Install CurseForge using your package manager.');
            await this.launcher.temporary(async temp => {
                const deb = path(temp, 'curseforge.deb');
                await this.launcher.download(`${vendor}/curseforge-latest-linux.deb`, deb);
                await adapter.installCurseforge(this.launcher, authorize, deb, reinstall);
            });
        } else if (mode === 'appimage') {
            const folder = path(this.root, 'curseforge');
            GLib.mkdir_with_parents(folder, 0o700);
            if (await this.launcher.realPath(folder) !== path(await this.launcher.realPath(this.root), 'curseforge'))
                throw new Error('Refusing to install outside the managed CurseForge folder.');
            const staging = path(folder, `.download-${GLib.uuid_string_random()}`);
            try {
                await this.launcher.download(`${vendor}/curseforge-latest-linux.AppImage`, staging);
                this.verifyHeader(staging, [[0, 0x7f], [1, 0x45], [2, 0x4c], [3, 0x46], [8, 0x41], [9, 0x49], [10, 0x02]]);
                if (this.launcher.runningCompanion('curseforge-appimage').length)
                    throw new Error('Close CurseForge before replacing it.');
                Gio.File.new_for_path(staging).set_attribute_uint32('unix::mode', 0o755, Gio.FileQueryInfoFlags.NONE, null);
                Gio.File.new_for_path(staging).move(
                    Gio.File.new_for_path(path(folder, 'CurseForge.AppImage')),
                    reinstall ? Gio.FileCopyFlags.OVERWRITE : Gio.FileCopyFlags.NONE, null, null);
            } finally {
                if (exists(staging))
                    Gio.File.new_for_path(staging).delete(null);
            }
        } else {
            await this.launcher.temporary(async temp => {
                const installer = path(temp, 'CurseForge-Setup.exe');
                await this.launcher.download(`${vendor}/curseforge-latest-win64.exe`, installer);
                this.verifyHeader(installer, [[0, 0x4d], [1, 0x5a]]);
                this.launcher.report('Complete the CurseForge Windows installer, then close it to finish setup.');
                await this.launcher.execute(installer);
            });
        }
        if (!this.executable(mode))
            throw new Error(mode === 'windows' ?
                'CurseForge setup finished, but its executable was not found. Use Locate Windows app to select it in the launcher prefix.' :
                'CurseForge setup finished, but its executable was not found.');
        this.launcher.shortcuts();
        this.launcher.report('CurseForge installed. Add your WoW game folder in CurseForge if it is not detected.');
    }

    async uninstall(mode) {
        if (!this.modes().some(option => option.id === mode))
            throw new Error('This CurseForge installation type is not supported on this distro.');
        if (this.launcher.runningCompanion(`curseforge-${mode}`).length)
            throw new Error('Close the selected CurseForge version before uninstalling it.');
        const executable = this.executable(mode);
        if (!executable)
            throw new Error('The selected CurseForge version is not installed.');
        if (mode === 'native') {
            const authorize = authorization(this.launcher);
            if (!authorize)
                throw new Error('System authorization is unavailable. Remove CurseForge using your package manager.');
            await this.launcher.distro().uninstallCurseforge(this.launcher, authorize);
        } else if (mode === 'appimage') {
            const folder = GLib.path_get_dirname(executable);
            const root = await this.launcher.realPath(this.root);
            if (await this.launcher.realPath(folder) !== path(root, 'curseforge'))
                throw new Error('Refusing to remove an AppImage outside the managed CurseForge folder.');
            Gio.File.new_for_path(executable).delete(null);
        } else {
            const folder = GLib.path_get_dirname(executable);
            const uninstaller = this.launcher.children(folder).find(name => /^uninstall curseforge\.exe$/i.test(name));
            if (!uninstaller)
                throw new Error('CurseForge uninstaller not found. Uninstall it from Windows settings in the Proton prefix.');
            await this.launcher.execute(path(folder, uninstaller));
        }
        if (mode === 'windows' ? exists(executable) : this.executable(mode))
            throw new Error('CurseForge is still installed. Complete its uninstaller or remove it using your package manager.');
        if (mode === 'windows' && this.launcher.settings.curseforgeWindows === executable)
            this.launcher.clearCurseforgeWindows(executable);
        this.launcher.shortcuts();
        this.launcher.report('CurseForge uninstalled. User settings were kept where supported by its uninstaller.');
    }

    async prepareLaunch(mode) {
        const executable = this.executable(mode);
        if (!executable)
            throw new Error('Install the selected CurseForge version first.');
        if (mode === 'windows')
            return this.launcher.prepareLaunch(executable);
        return {argv: [executable], options: mode === 'appimage' ? {env: {APPIMAGE_EXTRACT_AND_RUN: '1'}} : {}};
    }
}
