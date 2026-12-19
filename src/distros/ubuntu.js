import GLib from 'gi://GLib';
import {missingRuntimePackages, validateAptRuntimePlan} from '../battlenet-runtime.js';

export function parseAptPolicy(output) {
    const packages = [];
    let current;
    for (const line of output.split('\n')) {
        const name = line.match(/^(\S+):$/);
        if (name) {
            current = {name: name[1]};
            packages.push(current);
        } else if (current) {
            const version = line.match(/^\s+(Installed|Candidate):\s+(\S+)/);
            if (version)
                current[version[1].toLowerCase()] = version[2];
        }
    }
    return packages;
}

const nvidiaPackage = name => /^(?:nvidia-|libnvidia-|linux-(?:modules|objects|signatures)-nvidia-)/.test(name);

export const ubuntu = {
    id: 'ubuntu',
    matches: os => os.id === 'ubuntu' || os.like.includes('ubuntu'),
    dependencyPackage: kind => kind === 'python' ? 'python3' : '7zip',
    manager: launcher => launcher.findProgram('apt-get'),
    curseforgeNativeExecutable: () => GLib.file_test('/opt/CurseForge/curseforge', GLib.FileTest.EXISTS) ?
        '/opt/CurseForge/curseforge' : null,

    async installCurseforge(launcher, authorize, deb) {
        if (!launcher.findProgram('dpkg-deb') || !this.manager(launcher))
            throw new Error('Installing CurseForge requires dpkg-deb and APT.');
        const name = (await launcher.run(['dpkg-deb', '-f', deb, 'Package'])).trim();
        const arch = (await launcher.run(['dpkg-deb', '-f', deb, 'Architecture'])).trim();
        if (name !== 'curseforge' || arch !== 'amd64')
            throw new Error('The downloaded package is not the expected x86_64 CurseForge package.');
        launcher.report('Requesting authorization to install the CurseForge package and its dependencies...');
        await launcher.run([...authorize, this.manager(launcher), 'install', '-y', '--no-install-recommends', deb]);
    },

    async installPackages(launcher, authorize, packages) {
        const manager = this.manager(launcher);
        await launcher.run([...authorize, manager, 'update']);
        await launcher.run([...authorize, manager, 'install', '-y', '--no-install-recommends', ...packages]);
    },

    async checkBattleNetRuntime(launcher) {
        const installed = (await launcher.run([
            'dpkg-query', '-W', '-f=${Package}:${Architecture}\t${db:Status-Status}\t${Version}\n',
        ])).split('\n').map(line => line.split('\t'))
            .filter(([, status]) => status === 'installed')
            .map(([name, , version]) => ({name, version}));
        const nvidia = installed.filter(pkg => /^libnvidia-gl-\d+(?:-server)?:amd64$/.test(pkg.name));
        if (nvidia.length > 1)
            throw new Error('Multiple NVIDIA library branches are installed. Configure matching 32-bit graphics libraries using Ubuntu tools.');
        const graphics = nvidia.length ?
            nvidia.map(pkg => [pkg.name, pkg.name.replace(/:amd64$/, ':i386')]) :
            [['mesa-vulkan-drivers:amd64', 'mesa-vulkan-drivers:i386']];
        for (const [nativeName, name] of graphics) {
            const native = installed.find(pkg => pkg.name === nativeName);
            const counterpart = installed.find(pkg => pkg.name === name);
            if (nvidia.length && counterpart && counterpart.version !== native.version)
                throw new Error('The installed 32-bit NVIDIA libraries do not match the native driver. Repair the driver packages using Ubuntu tools.');
        }
        const packages = missingRuntimePackages(installed, ['libc6:i386', 'libvulkan1:i386'], graphics);
        const specs = packages.map(name => {
            const native = installed.find(pkg => pkg.name === name.replace(/:i386$/, ':amd64'));
            return name.startsWith('libnvidia-gl-') ? `${name}=${native.version}` : name;
        });
        const architectures = (await launcher.run(['dpkg', '--print-foreign-architectures'])).trim().split(/\s+/);
        return {packages, specs, enableI386: !architectures.includes('i386')};
    },

    async installBattleNetRuntime(launcher, authorize, plan) {
        if (plan.enableI386)
            await launcher.run([...authorize, 'dpkg', '--add-architecture', 'i386']);
        const manager = this.manager(launcher);
        await launcher.run([...authorize, manager, 'update']);
        const output = await launcher.run([manager, '--simulate', 'install', '--no-install-recommends', ...plan.specs],
            {env: {LC_ALL: 'C'}});
        validateAptRuntimePlan(output);
        await launcher.run([...authorize, manager, 'install', '-y', '--no-install-recommends', '--no-remove', ...plan.specs]);
    },

    async checkDrivers(driver) {
        const {launcher} = driver;
        const runningVersion = driver.runningVersion();
        if (!launcher.findProgram('dpkg-query') || !launcher.findProgram('apt-cache'))
            throw new Error('Ubuntu driver checking requires dpkg-query and apt-cache.');
        const installed = (await launcher.run([
            'dpkg-query', '-W', '-f=${binary:Package}\t${db:Status-Status}\t${Version}\n',
        ])).split('\n').map(line => line.split('\t'))
            .filter(([name, status]) => status === 'installed' && nvidiaPackage(name))
            .map(([name, , version]) => ({name, version}));
        let recommended = null;
        let recommendationNote = '';
        if (launcher.findProgram('ubuntu-drivers')) {
            const devices = await launcher.run(['ubuntu-drivers', 'devices'], {env: {LC_ALL: 'C'}});
            const recommendations = [...new Set([...devices.matchAll(/driver\s*:\s*(nvidia-driver-[\w-]+)\s+.*\brecommended\b/g)].map(match => match[1]))];
            if (recommendations.length === 1)
                recommended = recommendations[0];
            else if (recommendations.length > 1)
                recommendationNote = 'Multiple GPU recommendations; choose a driver in Ubuntu Additional Drivers.';
        } else {
            recommendationNote = 'Use Ubuntu Additional Drivers for branch recommendations.';
        }
        const policies = installed.length ?
            parseAptPolicy(await launcher.run(['apt-cache', 'policy', ...installed.map(pkg => pkg.name)], {env: {LC_ALL: 'C'}})) : [];
        const nativeArchitecture = installed.length ? (await launcher.run(['dpkg', '--print-architecture'])).trim() : null;
        const updates = [];
        for (const pkg of installed) {
            const nativeName = pkg.name.endsWith(`:${nativeArchitecture}`) ? pkg.name.slice(0, -nativeArchitecture.length - 1) : pkg.name;
            const policy = policies.find(entry => entry.name === pkg.name) ?? policies.find(entry => entry.name === nativeName);
            if (!policy?.candidate)
                throw new Error(`APT returned no candidate information for ${pkg.name}.`);
            if (policy.candidate === '(none)')
                continue;
            const comparison = await launcher.runResult(['dpkg', '--compare-versions', policy.candidate, 'gt', pkg.version], [0, 1]);
            if (comparison.code === 0)
                updates.push({name: pkg.name, installed: pkg.version, candidate: policy.candidate});
        }
        const drivers = installed.filter(pkg => /^nvidia-driver-\d+(?:-server)?(?:-open)?$/.test(pkg.name));
        let plan = null;
        if (drivers.length) {
            const packages = [...new Set([...drivers.map(pkg => pkg.name), ...updates.map(pkg => pkg.name)])];
            plan = {manager: 'apt-get', packages, onlyUpgrade: true,
                description: `APT will refresh indexes and upgrade the installed package selection:\n${packages.join(', ')}`};
        } else if (!runningVersion && recommended) {
            plan = {manager: 'apt-get', packages: [recommended], onlyUpgrade: false,
                description: `APT will refresh indexes and install Ubuntu's recommended package: ${recommended}.`};
        }
        const message = [
            `NVIDIA loaded: ${runningVersion ?? 'not loaded'}.`,
            updates.length ? `Updates in cached APT indexes: ${updates.map(pkg => `${pkg.name} ${pkg.installed} -> ${pkg.candidate}`).join('; ')}.` :
                'No NVIDIA package upgrades found in cached APT indexes.',
            recommended ? `Ubuntu recommendation: ${recommended}. Updates keep the installed metapackage selection.` : recommendationNote,
            !drivers.length && runningVersion ? 'No distro driver metapackage detected; manage this installation manually.' : '',
            'Update refreshes APT indexes before installing. A restart may be required.',
        ].filter(Boolean).join('\n');
        return {distro: this.id, hardware: true, runningVersion, installed, updates, recommended, source: 'cached', message, plan};
    },

    async updateDrivers(launcher, authorize, plan) {
        if (plan.manager !== 'apt-get' || !plan.packages.length)
            throw new Error('Invalid Ubuntu driver update plan.');
        const manager = this.manager(launcher);
        if (!manager)
            throw new Error('APT is unavailable.');
        launcher.report('Refreshing APT indexes for the confirmed NVIDIA update...');
        await launcher.run([...authorize, manager, 'update']);
        const args = ['install', '-y', '--no-install-recommends'];
        if (plan.onlyUpgrade)
            args.push('--only-upgrade');
        await launcher.run([...authorize, manager, ...args, ...plan.packages]);
    },

    previewDriverUpdate() {
        return {
            distro: this.id, hardware: true, runningVersion: '620.1', source: 'cached',
            installed: [{name: 'nvidia-driver-620-open', version: '620.1'}],
            updates: [{name: 'nvidia-driver-620-open', installed: '620.1', candidate: '620.2'}],
            message: 'PREVIEW: An NVIDIA package update is available in cached Ubuntu indexes. Real updates preserve the installed package selection and require confirmation.',
            plan: {manager: 'apt-get', packages: ['nvidia-driver-620-open'], onlyUpgrade: true,
                description: 'PREVIEW ONLY: APT package update. Installation is disabled.'},
        };
    },
};
