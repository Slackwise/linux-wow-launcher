export function parseArchUpdates(output) {
    return output.split('\n').filter(line => line.trim()).map(line => {
        const match = line.match(/^(\S+)\s+(\S+)\s+->\s+(\S+)$/);
        if (!match)
            throw new Error(`Unexpected package-update output: ${line}`);
        return {name: match[1], installed: match[2], candidate: match[3]};
    });
}

const nvidiaPackage = name => /^(?:nvidia(?:-|$)|lib32-nvidia-|opencl-nvidia|lib32-opencl-nvidia|linux-.*-nvidia)/.test(name);
const advice = 'Update Arch/CachyOS yourself using the distro updater or a full pacman -Syu upgrade, then restart if needed. This app never triggers a driver-only or full system upgrade on Arch/CachyOS.';

export const arch = {
    id: 'arch',
    matches: os => ['arch', 'cachyos'].includes(os.id) || os.like.includes('arch'),
    dependencyPackage: kind => kind === 'python' ? 'python' : '7zip',
    manager: launcher => launcher.findProgram('pacman'),

    async installPackages(launcher, authorize, packages) {
        await launcher.run([...authorize, this.manager(launcher), '-S', '--needed', '--noconfirm', ...packages]);
    },

    async checkDrivers(driver) {
        const {launcher} = driver;
        const runningVersion = driver.runningVersion();
        if (!this.manager(launcher))
            throw new Error('Arch/CachyOS driver checking requires pacman.');
        const installed = (await launcher.run(['pacman', '-Q'])).split('\n').map(line => line.trim().split(/\s+/))
            .filter(([name]) => nvidiaPackage(name)).map(([name, version]) => ({name, version}));
        const fresh = Boolean(launcher.findProgram('checkupdates'));
        const result = fresh ?
            await launcher.runResult(['checkupdates'], [0, 2]) :
            await launcher.runResult(['pacman', '-Qu'], [0, 1]);
        const updates = parseArchUpdates(result.output).filter(pkg => nvidiaPackage(pkg.name));
        const message = [
            `NVIDIA loaded: ${runningVersion ?? 'not loaded'}.`,
            updates.length ? `NVIDIA updates: ${updates.map(pkg => `${pkg.name} ${pkg.installed} -> ${pkg.candidate}`).join('; ')}.` :
                `No NVIDIA upgrades found in ${fresh ? 'fresh' : 'cached'} package indexes.`,
            fresh ? 'checkupdates uses a separate check database; system package indexes are unchanged.' :
                'checkupdates is unavailable; cached pacman indexes may be stale.',
            advice,
        ].join('\n');
        return {distro: this.id, hardware: true, runningVersion, installed, updates, source: fresh ? 'fresh' : 'cached', message, plan: null};
    },

    previewDriverUpdate() {
        return {
            distro: this.id, hardware: true, runningVersion: '620.1', source: 'fresh',
            installed: [{name: 'nvidia-utils', version: '620.1'}],
            updates: [{name: 'nvidia-utils', installed: '620.1', candidate: '620.2'}],
            message: `PREVIEW: NVIDIA updates are available.\n${advice}`, plan: null,
        };
    },
};
