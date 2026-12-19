import GLib from 'gi://GLib';

const nvidiaPackage = name => /^(?:(?:akmod|kmod)-nvidia(?:-|$)|xorg-x11-drv-nvidia(?:-|$)|nvidia-driver(?:-|$)|nvidia-(?:settings|modprobe|persistenced))/.test(name);

export function parseRpmPackages(output) {
    return output.split('\n').filter(line => line.trim()).map(line => {
        const fields = line.split('\t');
        if (fields.length !== 3 || fields.some(field => !field))
            throw new Error(`Unexpected RPM package-query output: ${line}`);
        const [name, version, arch] = fields;
        return {name, version, arch};
    });
}

export const fedora = {
    id: 'fedora',
    matches: os => os.id === 'fedora' || os.like.includes('fedora'),
    dependencyPackage: kind => kind === 'python' ? 'python3' : '7zip',
    manager: launcher => launcher.findProgram('dnf5') ?? launcher.findProgram('dnf'),
    isImmutable: () => GLib.file_test('/run/ostree-booted', GLib.FileTest.EXISTS),

    async installPackages(launcher, authorize, packages) {
        if (this.isImmutable())
            throw new Error('Install missing dependencies using Fedora Atomic system tools, then retry.');
        await launcher.run([...authorize, this.manager(launcher), 'install', '-y', ...packages]);
    },

    async checkDrivers(driver) {
        const {launcher} = driver;
        const runningVersion = driver.runningVersion();
        if (this.isImmutable()) {
            return {distro: this.id, hardware: true, runningVersion, advisory: true, plan: null,
                message: 'Fedora Atomic systems use image-based updates. Update NVIDIA through GNOME Software or rpm-ostree; this app will not run DNF transactions.'};
        }
        const manager = this.manager(launcher);
        if (!manager || !launcher.findProgram('rpm'))
            throw new Error('Fedora driver checking requires RPM and DNF.');
        const installed = parseRpmPackages(await launcher.run([
            'rpm', '-qa', '--queryformat', '%{NAME}\t%{EPOCHNUM}:%{VERSION}-%{RELEASE}\t%{ARCH}\n',
        ])).filter(pkg => nvidiaPackage(pkg.name));
        if (!installed.length) {
            return {distro: this.id, hardware: true, runningVersion, installed, updates: [], advisory: true, plan: null,
                message: 'No packaged Fedora NVIDIA driver was found. Configure the correct driver and trusted repository using Fedora/RPM Fusion guidance first. This app does not enable repositories or guess a driver series.'};
        }
        const packages = [...new Set(installed.map(pkg => `${pkg.name}.${pkg.arch}`))];
        const candidates = parseRpmPackages(await launcher.run([
            manager, '--cacheonly', '--quiet', 'repoquery', '--upgrades', '--latest-limit=1',
            '--queryformat', '%{name}\t%{evr}\t%{arch}\n', ...packages,
        ], {env: {LC_ALL: 'C'}}));
        const updates = candidates.flatMap(candidate => {
            const previous = installed.find(pkg => pkg.name === candidate.name && pkg.arch === candidate.arch);
            return previous ? [{name: `${candidate.name}.${candidate.arch}`, installed: previous.version, candidate: candidate.version}] : [];
        });
        const message = [
            `NVIDIA loaded: ${runningVersion ?? 'not loaded'}.`,
            updates.length ? `Updates in cached DNF metadata: ${updates.map(pkg => `${pkg.name} ${pkg.installed} -> ${pkg.candidate}`).join('; ')}.` :
                'No NVIDIA upgrades found in cached DNF metadata. Cached results may be stale.',
            'Confirmed updates refresh metadata and upgrade existing NVIDIA package names only, using configured repositories. No repositories are added.',
            'Allow akmods to finish building before restarting. Secure Boot may require key enrollment through Fedora tools.',
        ].join('\n');
        return {
            distro: this.id, hardware: true, runningVersion, installed, updates, source: 'cached', message,
            plan: {manager, packages, onlyUpgrade: true,
                description: `DNF will refresh metadata and upgrade these existing Fedora NVIDIA packages:\n${packages.join(', ')}\nNo repositories will be added. Allow kernel-module builds to finish before restarting.`},
        };
    },

    async updateDrivers(launcher, authorize, plan) {
        if (this.isImmutable() || plan.manager !== this.manager(launcher) || !plan.packages.length)
            throw new Error('No supported Fedora driver update plan. Use Fedora system tools.');
        launcher.report('Refreshing metadata and upgrading the confirmed Fedora NVIDIA packages...');
        await launcher.run([...authorize, plan.manager, '--refresh', '--best', '--setopt=allow_vendor_change=False',
            'upgrade', '-y', ...plan.packages]);
    },

    previewDriverUpdate() {
        return {
            distro: this.id, hardware: true, runningVersion: '620.1', source: 'cached',
            installed: [{name: 'akmod-nvidia', version: '620.1', arch: 'x86_64'}],
            updates: [{name: 'akmod-nvidia.x86_64', installed: '620.1', candidate: '620.2'}],
            message: 'PREVIEW: A Fedora NVIDIA update is available. Real updates use existing packages and configured repositories; akmods and Secure Boot may need attention.',
            plan: {manager: '/usr/bin/dnf5', packages: ['akmod-nvidia.x86_64'], onlyUpgrade: true,
                description: 'PREVIEW ONLY: DNF package update. Installation is disabled.'},
        };
    },
};
