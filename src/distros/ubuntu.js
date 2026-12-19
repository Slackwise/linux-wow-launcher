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

function repairOperations(output, packages, nativeArchitecture) {
    if (/reinstallation of .* (?:not possible|cannot be downloaded)|unable to locate package|broken packages/i.test(output))
        throw new Error('APT cannot reinstall all requested NVIDIA packages. Repair the package repositories first.');
    const operations = output.split('\n').filter(line => /^(?:Inst|Remv) /.test(line));
    const summary = output.match(/^(\d+) upgraded, (\d+) newly installed, (?:(\d+) reinstalled, )?(\d+) to remove/m);
    if (!summary || !operations.length ||
        operations.filter(line => line.startsWith('Inst ')).length !== Number(summary[1]) + Number(summary[2]) + Number(summary[3] ?? 0) ||
        operations.filter(line => line.startsWith('Remv ')).length !== Number(summary[4]))
        throw new Error('Could not verify the NVIDIA package repair plan from APT.');
    const unrelated = operations.filter(line => line.startsWith('Remv '))
        .map(line => line.split(/\s+/)[1])
        .filter(name => !/^(?:nvidia-|libnvidia-|xserver-xorg-video-nvidia-|linux-(?:modules|objects|signatures)-nvidia-)/.test(name));
    if (unrelated.length)
        throw new Error(`APT would remove unrelated packages: ${unrelated.join(', ')}. Use Ubuntu Additional Drivers instead.`);
    const normalize = name => name.replace(new RegExp(`:${nativeArchitecture}$`), '');
    const installed = new Set(operations.filter(line => line.startsWith('Inst '))
        .map(line => normalize(line.split(/\s+/)[1])));
    const missing = packages.filter(name => !installed.has(normalize(name)));
    if (missing.length)
        throw new Error(`APT would not reinstall these NVIDIA packages: ${missing.join(', ')}.`);
    return operations;
}

export const ubuntu = {
    id: 'ubuntu',
    matches: os => os.id === 'ubuntu' || os.like.includes('ubuntu'),
    dependencyPackage: kind => kind === 'python' ? 'python3' : '7zip',
    manager: launcher => launcher.findProgram('apt-get'),
    curseforgeNativeExecutable: () => GLib.file_test('/opt/CurseForge/curseforge', GLib.FileTest.EXISTS) ?
        '/opt/CurseForge/curseforge' : null,

    async installCurseforge(launcher, authorize, deb, reinstall = false) {
        if (!launcher.findProgram('dpkg-deb') || !this.manager(launcher))
            throw new Error('Installing CurseForge requires dpkg-deb and APT.');
        const name = (await launcher.run(['dpkg-deb', '-f', deb, 'Package'])).trim();
        const arch = (await launcher.run(['dpkg-deb', '-f', deb, 'Architecture'])).trim();
        if (name !== 'curseforge' || arch !== 'amd64')
            throw new Error('The downloaded package is not the expected x86_64 CurseForge package.');
        launcher.report('Requesting authorization to install the CurseForge package and its dependencies...');
        await launcher.run([...authorize, this.manager(launcher), 'install', '-y', '--no-install-recommends',
            ...(reinstall ? ['--reinstall'] : []), deb]);
    },

    async uninstallCurseforge(launcher, authorize) {
        const manager = this.manager(launcher);
        if (!manager)
            throw new Error('APT is unavailable. Remove CurseForge using your package manager.');
        const plan = await launcher.run([manager, '--simulate', 'remove', 'curseforge'], {env: {LC_ALL: 'C'}});
        const removals = [...plan.matchAll(/^Remv\s+(\S+)/gm)].map(match => match[1]);
        if (removals.some(name => name !== 'curseforge' && !name.startsWith('curseforge:')))
            throw new Error(`APT would remove additional packages: ${removals.join(', ')}. Remove CurseForge manually.`);
        await launcher.run([...authorize, manager, 'remove', '-y', 'curseforge']);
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

    async planNvidiaRepair(driver) {
        const {launcher} = driver;
        const manager = this.manager(launcher);
        if (!manager || !launcher.findProgram('ubuntu-drivers') || !launcher.findProgram('dpkg-query') ||
            !launcher.findProgram('dpkg'))
            throw new Error('Ubuntu driver repair requires ubuntu-drivers, APT and dpkg.');
        const devices = await launcher.run(['ubuntu-drivers', 'devices'], {env: {LC_ALL: 'C'}});
        const recommendations = [...new Set([...devices.matchAll(/driver\s*:\s*(nvidia-driver-(\d+)(?:-server)?(?:-open)?)\s+.*\brecommended\b/g)]
            .map(match => match[1]))];
        if (recommendations.length !== 1)
            throw new Error('Ubuntu did not report one unambiguous recommended NVIDIA driver. Use Additional Drivers to select one.');
        const recommended = recommendations[0];
        const branch = recommended.match(/^nvidia-driver-(\d+)/)[1];
        const installed = (await launcher.run(['dpkg-query', '-W',
            '-f=${binary:Package}\t${db:Status-Status}\t${Version}\n'])).split('\n')
            .map(line => line.split('\t')).filter(([, state]) => state === 'installed').map(([name]) => name);
        const branchPackage = new RegExp(`^(?:nvidia-|libnvidia-|xserver-xorg-video-nvidia-|linux-(?:modules|objects|signatures)-nvidia-)[a-z0-9+.-]*${branch}(?:[^0-9]|$)`);
        const packages = [...new Set([recommended, ...installed.filter(name =>
            branchPackage.test(name) || /^(?:nvidia-settings|nvidia-prime|libnvidia-egl-(?:wayland|gbm)\d*)(?::[a-z0-9]+)?$/.test(name))])].sort();
        const nativeArchitecture = (await launcher.run(['dpkg', '--print-architecture'])).trim();
        if (!/^[a-z0-9]+$/.test(nativeArchitecture))
            throw new Error('Could not determine the native package architecture.');
        const output = await launcher.run([manager, '--simulate', 'install', '--reinstall', ...packages], {env: {LC_ALL: 'C'}});
        const operations = repairOperations(output, packages, nativeArchitecture);
        let secureBoot = 'Secure Boot status unavailable; check Ubuntu firmware settings.';
        if (launcher.findProgram('mokutil')) {
            const result = await launcher.runResult(['mokutil', '--sb-state'], [0, 1]);
            secureBoot = result.output.trim() || secureBoot;
        }
        return {recommended, packages, operations, secureBoot};
    },

    async repairNvidia(launcher, authorize, plan) {
        await launcher.run([...authorize, this.manager(launcher), 'install', '--reinstall', '-y', ...plan.packages]);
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
