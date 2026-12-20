import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {DriverUpdates} from '../src/drivers.js';
import {parseAptPolicy} from '../src/distros/ubuntu.js';
import {parseArchUpdates} from '../src/distros/arch.js';
import {fedora, parseRpmPackages} from '../src/distros/fedora.js';
import {SelfUpdate} from '../src/self-update.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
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

let failure = false;
let temporary;
try {
    if (ARGV[0] !== '--system-check') {
        temporary = GLib.dir_make_tmp('linux-wow-launcher-updates-tests-XXXXXX');
        GLib.setenv('XDG_DATA_HOME', `${temporary}/data`, true);
        GLib.setenv('XDG_CONFIG_HOME', `${temporary}/config`, true);
    }
    const {Launcher} = await import('../src/core.js');
    const {latestScheduledDate, runUpdateChecks, UpdateSchedule} = await import('../src/update-schedule.js');
    if (ARGV[0] === '--system-check') {
        const launcher = new Launcher(print);
        const [proton, umu, driver] = await Promise.all([
            launcher.checkProtonUpdate(), launcher.checkUmuUpdate(), new DriverUpdates(launcher).check(),
        ]);
        print(`Proton: installed=${proton.installedVersion ?? 'none'}, latest=${proton.latestVersion}, update=${proton.updateAvailable}`);
        print(umu.message ?? `UMU: installed=${umu.installedVersion ?? 'unknown'}, latest=${umu.latestVersion}, update=${umu.updateAvailable}`);
        print(driver.message);
    } else {
        const order = [];
        await runUpdateChecks(async () => { order.push('launcher-start'); await Promise.resolve(); order.push('launcher-end'); },
            [async () => { order.push('proton'); }, async () => { order.push('driver'); }]);
        assert(order.join(',') === 'launcher-start,launcher-end,proton,driver',
            'Launcher check must finish before the other checks begin');
        const afterFailure = [];
        await runUpdateChecks(
            () => Promise.reject(new Error('offline')).catch(() => { afterFailure.push('launcher-failed'); }),
            [async () => { afterFailure.push('proton'); }]);
        assert(afterFailure.join(',') === 'launcher-failed,proton', 'A failed launcher check must not block other checks');
        const date = value => GLib.DateTime.new_from_iso8601(value, null);
        assert(latestScheduledDate(date('2026-03-08T15:59:00Z')) === '2026-03-07',
            'Before 9 a.m. PDT the previous scheduled day is due');
        assert(latestScheduledDate(date('2026-03-08T16:00:00Z')) === '2026-03-08',
            'Schedule must follow Pacific daylight saving time');
        assert(latestScheduledDate(date('2026-12-18T16:59:00Z')) === '2026-12-17' &&
            latestScheduledDate(date('2026-12-18T17:00:00Z')) === '2026-12-18',
        'Schedule must follow Pacific standard time');
        const scheduleFile = `${temporary}/schedule.json`;
        const schedule = new UpdateSchedule(scheduleFile);
        assert(schedule.claim(date('2026-12-18T18:00:00Z')), 'A missed scheduled check must be claimed');
        assert(!new UpdateSchedule(scheduleFile).claim(date('2026-12-19T16:59:00Z')),
            'Repeated launches before the next 9 a.m. must not recheck');
        assert(schedule.claim(date('2026-12-19T17:00:00Z')), 'The next daily check must become due at 9 a.m.');
        assert(schedule.claim(date('2026-12-21T16:00:00Z')), 'A missed check must catch up before 9 a.m.');
        assert(!schedule.claim(date('2026-12-21T17:00:00Z')), 'An early catch-up must not repeat at 9 a.m. on the same day');
        assert(schedule.claim(date('2026-12-22T16:00:00Z'), true), 'Manual checks can bypass the daily limit');
        assert(!schedule.claim(date('2026-12-22T17:00:00Z')), 'A manual morning check must prevent an automatic duplicate');
        const selfBackend = new Launcher();
        const root = `${temporary}/self`;
        const app = `${root}/app`;
        const bin = `${temporary}/bin/linux-wow-launcher`;
        selfBackend.bin = bin;
        GLib.mkdir_with_parents(`${app}/src`, 0o700);
        GLib.mkdir_with_parents(`${temporary}/bin`, 0o700);
        GLib.file_set_contents(`${app}/src/main.js`, 'old app');
        GLib.file_set_contents(`${app}/VERSION`, 'v1\n');
        GLib.file_set_contents(bin, 'old wrapper');
        GLib.file_set_contents(`${root}/game-data`, 'keep');
        const repository = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
        const packageSource = `${temporary}/package-source`;
        GLib.mkdir_with_parents(packageSource, 0o700);
        await selfBackend.run(['cp', '-a', '--', ...['src', 'bin', 'data', 'scripts', 'install.sh', 'README.md', 'LICENSE']
            .map(name => `${repository}/${name}`), packageSource]);
        GLib.file_set_contents(`${packageSource}/VERSION`, 'v2\n');
        const releaseDir = `${temporary}/release`;
        await selfBackend.run(['bash', `${packageSource}/scripts/package.sh`, releaseDir], {env: {LWL_RELEASE_VERSION: 'v2'}});
        await rejects(() => selfBackend.run(['bash', `${packageSource}/scripts/package.sh`, releaseDir],
            {env: {LWL_RELEASE_VERSION: 'v3'}}), 'does not match');
        const archive = `${releaseDir}/linux-wow-launcher.tar.gz`;
        const digest = (await selfBackend.run(['sha256sum', archive])).split(/\s/)[0];
        const appRelease = {tag_name: 'v2', assets: [{
            name: 'linux-wow-launcher.tar.gz',
            browser_download_url: 'https://github.com/Slackwise/linux-wow-launcher/releases/download/v2/linux-wow-launcher.tar.gz',
            digest: `sha256:${digest}`,
        }]};
        selfBackend.release = async () => appRelease;
        selfBackend.download = async (_url, destination) => {
            Gio.File.new_for_path(archive).copy(Gio.File.new_for_path(destination), Gio.FileCopyFlags.NONE, null, null);
        };
        let desktopUpdated = false;
        const self = new SelfUpdate(selfBackend, root, () => { desktopUpdated = true; });
        assert((await self.check()).updateAvailable, 'A different launcher release must be offered');
        const wrongDigest = {...appRelease, assets: [{...appRelease.assets[0], digest: `sha256:${'0'.repeat(64)}`}]};
        await rejects(() => self.install(wrongDigest), 'Checksum mismatch');
        assert(self.installedVersion() === 'v1', 'A failed download must preserve the installed version');
        const wrongVersion = {...appRelease, tag_name: 'v3'};
        await rejects(() => self.install(wrongVersion), 'does not match');
        assert(self.installedVersion() === 'v1', 'An archive with a mismatched version must not install');
        const failing = new SelfUpdate(selfBackend, root, () => { throw new Error('desktop failure'); });
        await rejects(() => failing.install(appRelease), 'desktop failure');
        assert(self.installedVersion() === 'v1' &&
            new TextDecoder().decode(GLib.file_get_contents(`${app}/src/main.js`)[1]) === 'old app' &&
            new TextDecoder().decode(GLib.file_get_contents(bin)[1]) === 'old wrapper',
        'Publication failures must restore the prior application and wrapper');
        await self.install(appRelease);
        assert(desktopUpdated && self.installedVersion() === 'v2' && GLib.file_test(bin, GLib.FileTest.IS_EXECUTABLE) &&
            GLib.file_test(`${root}/game-data`, GLib.FileTest.EXISTS), 'Update must preserve user data and install the new version');
        for (const name of ['battlenet', 'wow-retail', 'wow-forever', 'wow-classic'])
            assert(GLib.file_test(`${app}/data/${name}.png`, GLib.FileTest.EXISTS),
                `Update must install bundled ${name} artwork`);
        for (const name of ['umu', 'nvidia'])
            assert(GLib.file_test(`${app}/data/${name}.svg`, GLib.FileTest.EXISTS),
                `Update must install bundled ${name} artwork`);
        for (const name of ['proton.png', 'ATTRIBUTION.txt'])
            assert(GLib.file_test(`${app}/data/${name}`, GLib.FileTest.EXISTS),
                `Update must install ${name}`);
        assert(!(await self.check()).updateAvailable, 'Installed release must not be offered again');
        GLib.file_set_contents(`${app}/VERSION`, 'v10\n');
        assert(!(await self.check()).updateAvailable, 'An older release must not replace a newer source installation');
        GLib.file_set_contents(`${app}/VERSION`, 'v1\n');
        selfBackend.release = async () => ({...appRelease, tag_name: 'v10'});
        assert((await self.check()).updateAvailable, 'Integer versions must compare numerically');
        selfBackend.release = async () => appRelease;
        GLib.unlink(`${app}/VERSION`);
        assert((await self.check()).installedVersion === null && (await self.check()).updateAvailable,
            'Older unversioned installations must be offered an update');
        await rejects(() => self.install({...appRelease, assets: []}), 'archive or its published SHA-256');
        const proton = new Launcher();
        const release = {
            tag_name: 'fixture-v2', assets: [{
                name: 'proton-cachyos-fixture-slr-x86_64.tar.xz',
                browser_download_url: 'https://github.com/CachyOS/proton-cachyos/releases/download/fixture/tool.tar.xz',
                digest: `sha256:${'a'.repeat(64)}`,
            }],
        };
        proton.release = async () => release;
        proton.download = () => { throw new Error('Update checks must not download binaries'); };
        let check = await proton.checkProtonUpdate();
        assert(check.installedVersion === null && check.updateAvailable, 'Missing Proton needs an install offer');
        GLib.mkdir_with_parents(`${temporary}/proton`, 0o700);
        GLib.file_set_contents(`${temporary}/proton/proton`, '');
        proton.proton = {version: 'fixture-v2', directory: `${temporary}/proton`};
        check = await proton.checkProtonUpdate();
        assert(!check.updateAvailable, 'Matching installed Proton must be up to date');
        proton.proton.version = 'fixture-v1';
        assert((await proton.checkProtonUpdate()).updateAvailable, 'Different latest release must offer an update');
        proton.release = async () => { throw new Error('API unavailable'); };
        await rejects(() => proton.checkProtonUpdate(), 'API unavailable');
        const exit = await proton.runResult(['sh', '-c', 'exit 2'], [0, 2]);
        assert(exit.code === 2, 'Documented no-update exit statuses must remain observable');
        await rejects(() => proton.runResult(['sh', '-c', 'exit 2']), 'exit 2');

        const noGpu = new DriverUpdates({
            run: () => { throw new Error('No GPU must not query package managers'); },
        });
        noGpu.distro = () => 'ubuntu';
        noGpu.hardwarePresent = () => false;
        assert(!(await noGpu.check()).hardware, 'Non-NVIDIA machines must not offer driver changes');

        const calls = [];
        const available = new Set(['dpkg-query', 'dpkg', 'apt-cache', 'ubuntu-drivers', 'pkexec', 'apt-get']);
        let installed = [
            'nvidia-driver-595-open\tinstalled\t595.58-1',
            'libnvidia-gl-595:amd64\tinstalled\t595.58-1',
            'nvidia-settings\tinstalled\t620.1-1',
            'nvidia-driver-580\tconfig-files\t580.1-1',
        ].join('\n');
        const ubuntu = new DriverUpdates({
            report: () => {},
            findProgram: name => available.has(name) ? `/usr/bin/${name}` : null,
            run: async argv => {
                calls.push(argv);
                if (argv[0] === 'dpkg-query')
                    return installed;
                if (argv[0] === 'ubuntu-drivers')
                    return 'driver : nvidia-driver-620-open - distro non-free recommended\n';
                if (argv[0] === 'dpkg')
                    return 'amd64\n';
                if (argv[0] === 'apt-cache')
                    return 'nvidia-driver-595-open:\n  Installed: 595.58-1\n  Candidate: 595.112-1\n' +
                        'libnvidia-gl-595:\n  Installed: 595.58-1\n  Candidate: 595.112-1\n' +
                        'nvidia-settings:\n  Installed: 620.1-1\n  Candidate: 580.1-1\n';
                return '';
            },
            runResult: async argv => ({output: '', code: argv[2] === '580.1-1' ? 1 : 0}),
        });
        ubuntu.distro = () => 'ubuntu';
        ubuntu.hardwarePresent = () => true;
        ubuntu.runningVersion = () => '595.58';
        let driver = await ubuntu.check();
        assert(driver.updates.length === 2, 'APT must compare versions, not count downgrades or removed packages');
        assert(driver.recommended === 'nvidia-driver-620-open' && !driver.plan.packages.includes(driver.recommended),
            'A recommendation must not silently switch an installed driver package');
        assert(!driver.plan.packages.includes('nvidia-settings'), 'Downgrade candidates must not enter an update plan');
        assert(driver.source === 'cached' && driver.message.includes('cached'), 'APT cache limitations must be explicit');
        assert(!calls.some(argv => argv[0] === '/usr/bin/pkexec'), 'Read-only checks must not request privilege');
        await ubuntu.update(driver);
        assert(calls.some(argv => argv[0] === '/usr/bin/pkexec' && argv[2] === 'update'), 'Confirmed Ubuntu update must refresh indexes');
        assert(calls.some(argv => argv.includes('--only-upgrade')), 'Existing Ubuntu driver installs must not be replaced by new recommendations');
        installed = '';
        driver = await ubuntu.check();
        assert(!driver.plan, 'A loaded unmanaged driver must not be replaced automatically');
        ubuntu.runningVersion = () => null;
        driver = await ubuntu.check();
        assert(driver.plan.packages[0] === 'nvidia-driver-620-open' && !driver.plan.onlyUpgrade,
            'A missing driver can offer the distro-recommended package');

        const repairCalls = [];
        let recommendation = 'driver : nvidia-driver-620-open - distro non-free recommended\n';
        let extraOperation = 'Remv nvidia-driver-595-open [595.1]\n';
        let omitPackage = false;
        const repair = new DriverUpdates({
            report: () => {},
            findProgram: name => ['apt-get', 'ubuntu-drivers', 'dpkg-query', 'dpkg', 'pkexec'].includes(name) ?
                `/usr/bin/${name}` : null,
            run: async argv => {
                repairCalls.push(argv);
                if (argv[0] === 'ubuntu-drivers')
                    return recommendation;
                if (argv[0] === 'dpkg-query')
                    return 'nvidia-driver-595-open\tinstalled\t595.1\n' +
                        'libnvidia-gl-620:amd64\tinstalled\t620.1\n' +
                        'libnvidia-gl-620:i386\tinstalled\t620.1\n' +
                        'linux-modules-nvidia-620-open-7.0.0-48-generic\tinstalled\t1\n' +
                        'unrelated-package\tinstalled\t1\n';
                if (argv[0] === 'dpkg')
                    return 'amd64\n';
                if (argv.includes('--simulate')) {
                    const packages = argv.slice(4);
                    const operations = (omitPackage ? packages.slice(1) : packages).map(name =>
                        `Inst ${name.replace(':amd64', '')} (620.1 Ubuntu)\n`).join('') + extraOperation;
                    const installs = (operations.match(/^Inst /gm) ?? []).length;
                    const removals = (operations.match(/^Remv /gm) ?? []).length;
                    return `0 upgraded, 0 newly installed, ${installs} reinstalled, ${removals} to remove and 0 not upgraded.\n` + operations;
                }
                return '';
            },
        });
        repair.distro = () => 'ubuntu';
        repair.hardwarePresent = () => true;
        const repairPlan = await repair.planRepair();
        assert(repairPlan.recommended === 'nvidia-driver-620-open' &&
            repairPlan.packages.includes('libnvidia-gl-620:i386') &&
            repairPlan.packages.includes('linux-modules-nvidia-620-open-7.0.0-48-generic') &&
            !repairPlan.packages.includes('nvidia-driver-595-open') &&
            repairPlan.operations.some(line => line.startsWith('Remv nvidia-driver-595-open')),
        'Repair must select the recommended branch, include installed matching libraries/modules and disclose removals');
        assert(!repairCalls.some(argv => argv[0] === '/usr/bin/pkexec'), 'Repair planning must not require authorization');
        extraOperation += 'Inst libvulkan1 (2 Ubuntu)\n';
        await rejects(() => repair.repair(repairPlan), 'plan changed');
        assert(!repairCalls.some(argv => argv[0] === '/usr/bin/pkexec'), 'A changed plan must not request authorization');
        extraOperation = 'Remv nvidia-driver-595-open [595.1]\n';
        await repair.repair(repairPlan);
        assert(repairCalls.some(argv => argv[0] === '/usr/bin/pkexec' && argv.includes('--reinstall') &&
            argv.includes('nvidia-driver-620-open')), 'Confirmed repair must reinstall the reviewed NVIDIA packages');
        extraOperation = 'Remv ubuntu-desktop [1]\n';
        await rejects(() => repair.planRepair(), 'unrelated packages');
        extraOperation = '';
        omitPackage = true;
        await rejects(() => repair.planRepair(), 'would not reinstall');
        omitPackage = false;
        recommendation += 'driver : nvidia-driver-595-open - distro non-free recommended\n';
        await rejects(() => repair.planRepair(), 'unambiguous');
        await rejects(() => noGpu.planRepair(), 'No NVIDIA');

        const archCalls = [];
        let fresh = true;
        let empty = false;
        const arch = new DriverUpdates({
            report: () => {},
            findProgram: name => ['pacman', 'pkexec'].includes(name) || (fresh && name === 'checkupdates') ? `/usr/bin/${name}` : null,
            run: async argv => {
                archCalls.push(argv);
                return argv[0] === 'pacman' ? 'linux-cachyos-nvidia-open 620.1-1\nnvidia-utils 620.1-1\ngtk4 4.20-1\n' : '';
            },
            runResult: async argv => {
                archCalls.push(argv);
                return {
                    code: empty ? fresh ? 2 : 1 : 0,
                    output: empty ? '' : 'linux-cachyos-nvidia-open 620.1-1 -> 620.2-1\nnvidia-utils 620.1-1 -> 620.2-1\ngtk4 4.20-1 -> 4.22-1\n',
                };
            },
        });
        arch.distro = () => 'arch';
        arch.hardwarePresent = () => true;
        arch.runningVersion = () => '620.1';
        driver = await arch.check();
        assert(driver.updates.length === 2 && driver.source === 'fresh', 'Arch must recognize CachyOS driver packages and filter unrelated updates');
        assert(driver.plan === null && driver.message.includes('yourself'), 'Arch updates must be advisory-only');
        await rejects(() => arch.update({...driver, plan: {manager: 'pacman'}}), 'advisory-only');
        assert(!archCalls.some(argv => argv.includes('-Syu') || argv.includes('-Sy') || argv.includes('-S')),
            'Arch must never trigger any driver or full system upgrade');
        empty = true;
        assert((await arch.check()).updates.length === 0, 'checkupdates exit 2 is a normal empty result');
        fresh = false;
        driver = await arch.check();
        assert(driver.source === 'cached' && driver.message.includes('may be stale'), 'Missing checkupdates must not claim fresh repository data');
        for (const manager of ['dnf', 'dnf5']) {
            const fedoraCalls = [];
            let rpmPackages = 'akmod-nvidia\t3:620.1-1.fc45\tx86_64\n' +
                'xorg-x11-drv-nvidia-libs\t3:620.1-1.fc45\ti686\n' +
                'gtk4\t0:4.20-1.fc45\tx86_64\n';
            const packages = new DriverUpdates({
                report: () => {},
                findProgram: name => ['rpm', 'pkexec', manager].includes(name) ? `/usr/bin/${name}` : null,
                run: async argv => {
                    fedoraCalls.push(argv);
                    if (argv[0] === 'rpm')
                        return rpmPackages;
                    if (argv.includes('repoquery'))
                        return 'akmod-nvidia\t3:620.2-1.fc45\tx86_64\n' +
                            'xorg-x11-drv-nvidia-libs\t3:620.2-1.fc45\ti686\n';
                    return '';
                },
            });
            packages.distro = () => 'fedora';
            packages.hardwarePresent = () => true;
            packages.runningVersion = () => '620.1';
            driver = await packages.check();
            assert(driver.updates.length === 2 && driver.source === 'cached', 'Fedora must preserve architecture and label cached results');
            assert(driver.plan.packages.includes('xorg-x11-drv-nvidia-libs.i686'), 'Fedora must keep installed multilib packages');
            assert(!fedoraCalls.some(argv => argv[0] === '/usr/bin/pkexec'), 'Fedora checks must be unprivileged');
            await packages.update(driver);
            const transaction = fedoraCalls.find(argv => argv[0] === '/usr/bin/pkexec');
            assert(transaction.includes('upgrade') && transaction.includes('--refresh') && transaction.includes('--best'),
                'Confirmed Fedora updates must refresh and upgrade existing packages');
            assert(!transaction.includes('--allowerasing') && !transaction.includes('install'),
                'Fedora driver updates must not erase or install a guessed driver series');
            rpmPackages = '';
            assert(!(await packages.check()).plan, 'Missing Fedora driver packages require manual repository/driver setup');
            const immutable = fedora.isImmutable;
            fedora.isImmutable = () => true;
            try {
                assert(!(await packages.check()).plan, 'Fedora Atomic must be advisory-only');
                await rejects(() => packages.update(driver), 'Fedora system tools');
            } finally {
                fedora.isImmutable = immutable;
            }
        }
        assert(parseRpmPackages('akmod-nvidia\t3:620.1-1.fc45\tx86_64\n')[0].version === '3:620.1-1.fc45',
            'RPM parsing must retain epochs');
        assert(parseAptPolicy('nvidia-utils-620:amd64:\n  Installed: 1:620.1\n  Candidate: 1:620.2\n')[0].candidate === '1:620.2',
            'APT policy parsing must support architecture suffixes and epochs');
        assert(parseArchUpdates('').length === 0, 'Empty package update output is valid');
        await rejects(async () => parseArchUpdates('repository refresh failed'), 'Unexpected package-update output');
        print('Update check and driver planning tests passed.');
    }
} catch (error) {
    failure = true;
    logError(error);
} finally {
    if (temporary) {
        const cleanup = Gio.Subprocess.new(['rm', '-rf', '--', temporary], Gio.SubprocessFlags.NONE);
        cleanup.wait_check(null);
    }
}
if (failure)
    imports.system.exit(1);
