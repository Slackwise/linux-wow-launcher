import GLib from 'gi://GLib';
import {detectDistro, distroById} from './distros/index.js';
import {authorization} from './system.js';

const read = filename => {
    const [, bytes] = GLib.file_get_contents(filename);
    return new TextDecoder().decode(bytes);
};

export class DriverUpdates {
    constructor(launcher) {
        this.launcher = launcher;
    }

    distro() {
        return detectDistro()?.id ?? 'unsupported';
    }

    hardwarePresent() {
        return this.launcher.children('/sys/bus/pci/devices').some(device => {
            const root = `/sys/bus/pci/devices/${device}`;
            return read(`${root}/vendor`).trim() === '0x10de' && /^0x03/.test(read(`${root}/class`).trim());
        });
    }

    runningVersion() {
        if (!GLib.file_test('/proc/driver/nvidia/version', GLib.FileTest.EXISTS))
            return null;
        const version = read('/proc/driver/nvidia/version').match(/\b(\d{3,4}\.\d+(?:\.\d+)?)\b/)?.[1];
        if (!version)
            throw new Error('Could not parse the loaded NVIDIA driver version.');
        return version;
    }

    async check() {
        const distro = this.distro();
        if (!this.hardwarePresent())
            return {distro, hardware: false, message: 'No NVIDIA graphics device detected.', plan: null};
        const adapter = distroById(distro);
        if (!adapter) {
            return {distro, hardware: true, runningVersion: this.runningVersion(), advisory: true,
                message: 'NVIDIA driver checking is unsupported on this distro. Use its system driver manager.', plan: null};
        }
        return adapter.checkDrivers(this);
    }

    async update(check) {
        const adapter = distroById(this.distro());
        if (!adapter?.updateDrivers)
            throw new Error('Driver updates are advisory-only on this distro. Update using its system tools.');
        if (!check.plan || check.distro !== adapter.id || !this.hardwarePresent())
            throw new Error('No applicable NVIDIA driver update plan. Recheck the system first.');
        const authorize = authorization(this.launcher);
        if (!authorize)
            throw new Error('System authorization is unavailable. Use your distro updater.');
        await adapter.updateDrivers(this.launcher, authorize, check.plan);
        this.launcher.report('System update completed. Allow driver-module builds to finish, then restart if required. Secure Boot may require key enrollment through distro tools. The app will not restart your system.');
    }

    async planRepair() {
        if (this.distro() !== 'ubuntu')
            throw new Error('Automatic NVIDIA repair is available only on Ubuntu.');
        if (!this.hardwarePresent())
            throw new Error('No NVIDIA graphics device detected.');
        return distroById('ubuntu').planNvidiaRepair(this);
    }

    async repair(plan) {
        const current = await this.planRepair();
        if (current.recommended !== plan.recommended || current.packages.join('\n') !== plan.packages.join('\n') ||
            current.operations.join('\n') !== plan.operations.join('\n') || current.secureBoot !== plan.secureBoot)
            throw new Error('The NVIDIA package plan changed. Review it again before installing.');
        const authorize = authorization(this.launcher);
        if (!authorize)
            throw new Error('System authorization is unavailable. Use Ubuntu Additional Drivers.');
        await distroById('ubuntu').repairNvidia(this.launcher, authorize, current);
        this.launcher.report('NVIDIA packages reinstalled. Restart the computer; Secure Boot may require key enrollment.');
    }
}
