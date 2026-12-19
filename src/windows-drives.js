import GLib from 'gi://GLib';

const path = (...parts) => GLib.build_filenamev(parts);

export class WindowsDrives {
    constructor(launcher) {
        this.launcher = launcher;
    }

    async volumes() {
        if (!this.launcher.findProgram('lsblk'))
            throw new Error('Detecting Windows drives requires lsblk. Mount the drive and use Browse instead.');
        const output = await this.launcher.run(['lsblk', '--json', '--paths', '--output', 'PATH,FSTYPE,LABEL,SIZE,MOUNTPOINTS,TYPE']);
        const parsed = JSON.parse(output);
        if (!Array.isArray(parsed.blockdevices))
            throw new Error('Could not read the block-device list.');
        const result = [];
        const visit = devices => {
            for (const device of devices) {
                if (device.fstype?.toLowerCase() === 'ntfs' && typeof device.path === 'string' &&
                    device.path.startsWith('/dev/') && ['part', 'disk'].includes(device.type)) {
                    if (!Array.isArray(device.mountpoints))
                        throw new Error(`Cannot determine mount points for ${device.path}.`);
                    result.push({device: device.path, label: device.label || 'Windows volume',
                        size: device.size || 'unknown size', mountpoints: device.mountpoints.filter(Boolean)});
                }
                if (device.children)
                    visit(device.children);
            }
        };
        visit(parsed.blockdevices);
        return result;
    }

    async mountReadOnly(volume) {
        if (!this.launcher.findProgram('udisksctl') || !this.launcher.findProgram('findmnt'))
            throw new Error('Read-only mounting requires udisksctl and findmnt. Mount the drive manually and use Browse.');
        const current = (await this.volumes()).find(item => item.device === volume.device);
        if (!current)
            throw new Error('The selected Windows volume is no longer available.');
        if (current.mountpoints.length)
            throw new Error('The selected volume is already mounted. Select it again to scan its existing mount.');
        await this.launcher.run(['udisksctl', 'mount', '--block-device', current.device, '--options', 'ro']);
        const mounted = (await this.volumes()).find(item => item.device === current.device);
        if (!mounted?.mountpoints.length)
            throw new Error('The drive was mounted, but its mount point could not be determined.');
        for (const mount of mounted.mountpoints) {
            const options = (await this.launcher.run(['findmnt', '-n', '-o', 'OPTIONS', '--target', mount])).trim().split(',');
            if (!options.includes('ro'))
                throw new Error(`The Windows drive at ${mount} is not mounted read-only. Unmount it before retrying.`);
        }
        return mounted;
    }

    async findInstalls(volume) {
        const candidates = new Map();
        for (const mountpoint of volume.mountpoints) {
            const mount = await this.launcher.realPath(mountpoint);
            const inspect = async parent => {
                for (const name of this.launcher.children(parent)) {
                    if (!/^world of warcraft$/i.test(name))
                        continue;
                    const folder = path(parent, name);
                    if (!GLib.file_test(folder, GLib.FileTest.IS_DIR))
                        continue;
                    const root = await this.launcher.realPath(folder);
                    if (!root.startsWith(`${mount}/`))
                        throw new Error(`Refusing a game folder outside the selected Windows volume: ${folder}`);
                    if (this.launcher.findWowExe(root) || this.launcher.children(root).some(
                        entry => /^_[a-z0-9][a-z0-9_]*_$/i.test(entry) && this.launcher.findWowExe(path(root, entry))))
                        candidates.set(root, this.launcher.describeWowInstall(root, `Windows: ${volume.label}`));
                }
            };
            await inspect(mount);
            for (const name of this.launcher.children(mount)) {
                if (!/^(?:games|program files(?: \(x86\))?|battle\.net|blizzard(?: entertainment)?)$/i.test(name))
                    continue;
                const parent = path(mount, name);
                if (!GLib.file_test(parent, GLib.FileTest.IS_DIR))
                    continue;
                const resolved = await this.launcher.realPath(parent);
                if (!resolved.startsWith(`${mount}/`))
                    throw new Error(`Refusing a folder outside the selected Windows volume: ${parent}`);
                await inspect(resolved);
                for (const sub of this.launcher.children(resolved)) {
                    if (/^(?:battle\.net|blizzard(?: entertainment)?)$/i.test(sub)) {
                        const nested = await this.launcher.realPath(path(resolved, sub));
                        if (!nested.startsWith(`${mount}/`))
                            throw new Error(`Refusing a folder outside the selected Windows volume: ${nested}`);
                        await inspect(nested);
                    }
                }
            }
        }
        return [...candidates.values()];
    }
}
