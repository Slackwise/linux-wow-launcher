import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {APP_ID, ROOT, Launcher, isWowTestClient, launcherIconName, wowEditionGroup, startProcess, finishProcess} from './core.js';
import {DriverUpdates} from './drivers.js';
import {notificationPreview, publishUpdateNotifications} from './notifications.js';
import {runUpdateChecks, UpdateSchedule} from './update-schedule.js';

const args = ARGV;
const smokeTest = args.includes('--smoke-test');
const previewArgument = args.find(arg => arg.startsWith('--test-update-notifications='));
const previewScenario = previewArgument?.slice('--test-update-notifications='.length);
const preview = previewArgument ? notificationPreview(previewScenario) : null;
if ((args[0] === '--launch' && args.length !== 2) ||
    (args[0] !== '--launch' && args.some(arg => arg !== '--smoke-test' && arg !== previewArgument))) {
    printerr('Usage: linux-wow-launcher [--launch <application>]');
    imports.system.exit(2);
}
const app = new Gtk.Application({
    application_id: APP_ID,
    flags: preview || smokeTest ? Gio.ApplicationFlags.NON_UNIQUE : Gio.ApplicationFlags.FLAGS_NONE,
});
let launcher;
let window;
let status;
let progress;
let progressTimer = 0;
let statusRevision = 0;
let busy = false;
const controls = [];
const launchControls = [];
const maintenanceActions = [];
const itemActions = [];
const detailActions = [];
const interactiveAreas = [];
const running = new Set();
const pendingBackgroundMessages = [];
let drivers;
let checkingUpdates = false;
let checkUpdatesAction;
let launcherCheck;
let protonCheck;
let umuCheck;
let driverCheck;
let protonUpdateButton;
let launcherUpdateButton;
let umuUpdateButton;
let driverUpdateButton;
let protonNotice;
let launcherNotice;
let umuNotice;
let driverNotice;
let protonDetails = 'Proton-CachyOS has not been checked yet.';
let launcherDetails = 'Linux WoW Launcher has not been checked yet.';
let umuDetails = 'UMU has not been checked yet.';
let driverDetails = 'NVIDIA drivers have not been checked yet.';
const notified = new Map();
let updateSchedule;
const variantGroups = [];
let testClientsCheckbox;
let restoringTestClients = false;
let curseforgeDropdown;
let curseforgeLaunchButton;
let curseforgeModes = [];

function report(message) {
    print(message);
    if (status) {
        status.set_label(message);
        statusRevision++;
    }
}

function reportBackground(message) {
    if (busy || checkingUpdates) {
        print(message);
        pendingBackgroundMessages.push(message);
    } else {
        report(message);
    }
}

function updateProgress() {
    const active = busy || checkingUpdates;
    progress.set_opacity(active ? 1 : 0);
    if (active && !progressTimer) {
        progress.pulse();
        progressTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            progress.pulse();
            return GLib.SOURCE_CONTINUE;
        });
    } else if (!active && progressTimer) {
        GLib.source_remove(progressTimer);
        progressTimer = 0;
        progress.set_fraction(0);
    }
    if (!active && pendingBackgroundMessages.length) {
        status.set_label(`${status.get_label()}\n${pendingBackgroundMessages.splice(0).join('\n')}`);
        statusRevision++;
    }
}

function confirm(title, detail, acceptLabel = 'Continue', parent = window) {
    Gtk.init();
    const dialog = new Gtk.MessageDialog({
        transient_for: parent ?? null, modal: true,
        message_type: Gtk.MessageType.QUESTION,
        text: title, secondary_text: detail,
    });
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button(acceptLabel, Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    return new Promise(resolve => {
        dialog.connect('response', (_dialog, response) => {
            dialog.destroy();
            resolve(response === Gtk.ResponseType.ACCEPT);
        });
        dialog.present();
    });
}

function confirmPackages(packageName, detail = 'Only this missing package and its dependencies will be installed using your distro package manager. System authorization is required. Proton and Windows applications remain in your user-local directory.') {
    return confirm(`Install missing system dependency: ${packageName}?`,
        detail, 'Install');
}

async function confirmMaintenance(title, detail, label) {
    if (running.size)
        throw new Error('Close launched Windows applications before maintenance.');
    const accepted = await confirm(title, `${detail}\n\nClose Battle.net, WoW, Archon and any other launcher using these files before continuing.`, label);
    if (!accepted)
        report('Cancelled. No files were changed.');
    return accepted;
}

function refresh() {
    const processing = busy || checkingUpdates;
    for (const area of interactiveAreas)
        area.set_sensitive(!processing);
    for (const action of detailActions)
        action.set_enabled(!processing);
    updateProgress();
    if (variantGroups.length) {
        const variants = launcher.wowVariants();
        for (const group of variantGroups) {
            const entries = variants.filter(variant => {
                const test = isWowTestClient(variant.kind, variant.executable);
                return group.id === 'test' ? test : !test && wowEditionGroup(variant.kind) === group.id;
            });
            const kinds = entries.map(variant => variant.kind);
            if (kinds.join('\n') !== group.kinds.join('\n')) {
                const selected = group.kinds[group.dropdown.get_selected()];
                group.kinds = kinds;
                group.dropdown.set_model(Gtk.StringList.new(entries.length ?
                    entries.map(variant => variant.label) : ['No installed clients detected']));
                const index = kinds.indexOf(selected);
                group.dropdown.set_selected(index >= 0 ? index : 0);
            }
            group.row.set_visible(group.id === 'classic' || (group.id === 'test' ?
                testClientsCheckbox.get_active() : entries.length > 0));
        }
    }
    for (const [button, kind] of launchControls)
        button.set_sensitive(!preview && !processing && Boolean(launcher.executable(kind)));
    for (const control of controls)
        control.set_sensitive(!preview && !processing);
    for (const group of variantGroups)
        group.button.set_sensitive(!preview && !processing && group.kinds.length > 0);
    if (curseforgeLaunchButton) {
        const mode = curseforgeModes[curseforgeDropdown.get_selected()]?.id;
        curseforgeLaunchButton.set_sensitive(!preview && !processing && Boolean(mode && launcher.curseforge.executable(mode)));
    }
    for (const [action, kind] of maintenanceActions)
        action.set_enabled(!preview && !processing && !running.size && (!kind || Boolean(launcher.executable(kind))));
    for (const action of itemActions)
        action.set_enabled(!preview && !processing);
    checkUpdatesAction?.set_enabled(!busy && !checkingUpdates);
    launcherUpdateButton?.set_sensitive(!preview && !busy && !checkingUpdates && Boolean(launcherCheck?.updateAvailable));
    protonUpdateButton?.set_sensitive(!preview && !busy && !running.size && !checkingUpdates && Boolean(protonCheck?.updateAvailable));
    umuUpdateButton?.set_sensitive(!preview && !busy && !running.size && !checkingUpdates && Boolean(umuCheck?.updateAvailable));
    driverUpdateButton?.set_sensitive(!preview && !busy && !running.size && !checkingUpdates && Boolean(driverCheck?.plan));
}

function setNotice(notice, text, show, warning = false) {
    notice.label.set_label(text);
    notice.bar.set_message_type(warning ? Gtk.MessageType.WARNING : Gtk.MessageType.INFO);
    notice.bar.set_visible(show);
    notice.bar.set_revealed(show);
}

function showProtonCheck(check) {
    protonCheck = check;
    protonDetails = `Installed: ${check.installedVersion ?? 'none'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local install/update is available.' : 'Proton-CachyOS is up to date.'}`;
    setNotice(protonNotice, `Proton-CachyOS ${check.latestVersion} is available.`, check.updateAvailable);
    protonUpdateButton.set_label(check.installedVersion ? 'Update' : 'Install');
    protonUpdateButton.set_visible(check.updateAvailable);
}

function showLauncherCheck(check) {
    launcherCheck = check;
    launcherDetails = `Installed: ${check.installedVersion ?? 'unknown (source or older installation)'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local update is available. Restart after installing.' : 'Linux WoW Launcher is up to date.'}`;
    setNotice(launcherNotice, `Linux WoW Launcher ${check.latestVersion} is available.`, check.updateAvailable);
    launcherUpdateButton.set_visible(check.updateAvailable);
}

function showUmuCheck(check) {
    umuCheck = check;
    umuDetails = check.message ?? `Installed: ${check.installedVersion ?? 'unknown'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local update is available.' : 'Portable UMU is up to date.'}`;
    setNotice(umuNotice, `UMU ${check.latestVersion} is available.`, check.updateAvailable);
    umuUpdateButton.set_visible(check.updateAvailable);
}

function showDriverCheck(check) {
    driverCheck = check;
    driverDetails = check.message;
    const updates = Boolean(check.updates?.length);
    const missing = Boolean(check.hardware && (!check.runningVersion || check.advisory));
    const install = check.plan?.onlyUpgrade === false;
    const summary = updates ? check.plan ? 'NVIDIA driver updates are available.' : 'NVIDIA updates are available. Update using your distro tools.' :
        'NVIDIA driver setup needs attention.';
    setNotice(driverNotice, summary, updates || missing || install, missing && !check.plan);
    driverUpdateButton.set_label(install ? 'Install' : 'Update');
    driverUpdateButton.set_visible(Boolean(check.plan) && (updates || install || missing));
}

function showCheckFailure(kind, error) {
    const message = error.message ?? String(error);
    console.error(message);
    if (kind === 'launcher') {
        launcherDetails = `Launcher update check failed: ${message}`;
        launcherUpdateButton.set_visible(false);
        setNotice(launcherNotice, 'Launcher update check failed. View details.', true, true);
    } else if (kind === 'proton') {
        protonDetails = `Proton update check failed: ${message}`;
        protonUpdateButton.set_visible(false);
        setNotice(protonNotice, 'Proton update check failed. View details.', true, true);
    } else if (kind === 'umu') {
        umuDetails = `UMU update check failed: ${message}`;
        umuUpdateButton.set_visible(false);
        setNotice(umuNotice, 'UMU update check failed. View details.', true, true);
    } else {
        driverDetails = `NVIDIA update check failed: ${message}`;
        driverUpdateButton.set_visible(false);
        setNotice(driverNotice, 'NVIDIA update check failed. View details.', true, true);
    }
}

function showUpdateDetails(kind) {
    window.present();
    const dialog = new Gtk.MessageDialog({
        transient_for: window, modal: true, message_type: Gtk.MessageType.INFO,
        text: kind === 'launcher' ? 'Linux WoW Launcher updates' : kind === 'proton' ? 'Proton-CachyOS updates' : kind === 'umu' ? 'UMU updates' : kind === 'driver' ? 'NVIDIA driver updates' : 'Update check details',
        secondary_text: kind === 'launcher' ? launcherDetails : kind === 'proton' ? protonDetails : kind === 'umu' ? umuDetails : kind === 'driver' ? driverDetails : `${launcherDetails}\n\n${protonDetails}\n\n${umuDetails}\n\n${driverDetails}`,
        buttons: Gtk.ButtonsType.CLOSE,
    });
    dialog.connect('response', () => dialog.destroy());
    dialog.present();
}

function updateNotice(operation, kind) {
    const bar = new Gtk.InfoBar({show_close_button: true, revealed: false, visible: false});
    const row = new Gtk.Box({spacing: 8});
    const label = new Gtk.Label({xalign: 0, wrap: true, hexpand: true});
    const action = button('Update', operation);
    const details = new Gtk.Button({label: 'Details'});
    details.connect('clicked', () => showUpdateDetails(kind));
    row.append(label);
    row.append(action);
    row.append(details);
    bar.add_child(row);
    bar.connect('response', () => {
        bar.set_revealed(false);
        bar.set_visible(false);
    });
    return {bar, label, action};
}

async function checkUpdates(nested = false) {
    if (checkingUpdates || (busy && !nested))
        return;
    const standalone = !busy;
    checkingUpdates = true;
    if (standalone && !preview)
        report('Checking for updates...');
    launcherCheck = null;
    protonCheck = null;
    umuCheck = null;
    driverCheck = null;
    protonDetails = 'Checking latest Proton-CachyOS release...';
    launcherDetails = 'Checking latest Linux WoW Launcher release...';
    umuDetails = 'Checking UMU...';
    driverDetails = 'Checking NVIDIA graphics and distro packages...';
    setNotice(protonNotice, '', false);
    setNotice(launcherNotice, '', false);
    setNotice(umuNotice, '', false);
    setNotice(driverNotice, '', false);
    app.hold();
    refresh();
    try {
        if (preview) {
            if (preview.launcherError)
                showCheckFailure('launcher', preview.launcherError);
            else
                showLauncherCheck(preview.launcher);
            if (preview.protonError)
                showCheckFailure('proton', preview.protonError);
            else
                showProtonCheck(preview.proton);
            if (preview.umuError)
                showCheckFailure('umu', preview.umuError);
            else
                showUmuCheck(preview.umu);
            if (preview.driverError)
                showCheckFailure('driver', preview.driverError);
            else
                showDriverCheck(preview.driver);
            notified.clear();
        } else {
            await runUpdateChecks(
                () => launcher.selfUpdate.check().then(showLauncherCheck, error => showCheckFailure('launcher', error)),
                [
                    () => launcher.checkProtonUpdate().then(showProtonCheck, error => showCheckFailure('proton', error)),
                    () => launcher.checkUmuUpdate().then(showUmuCheck, error => showCheckFailure('umu', error)),
                    () => drivers.check().then(showDriverCheck, error => showCheckFailure('driver', error)),
                ]);
        }
        publishUpdateNotifications(app, protonCheck, driverCheck, notified, Boolean(preview), umuCheck, launcherCheck);
        if (standalone && !preview)
            report([launcherCheck, protonCheck, umuCheck, driverCheck].every(Boolean) ?
                'Update checks complete.' : 'Some update checks failed. See the notices for details.');
    } finally {
        checkingUpdates = false;
        refresh();
        app.release();
    }
}

async function updateLauncher() {
    if (preview)
        throw new Error('Notification previews cannot install software.');
    const check = launcherCheck;
    if (!check?.updateAvailable)
        throw new Error('Check for launcher updates first.');
    if (await confirm('Update Linux WoW Launcher?',
        `Installed: ${check.installedVersion ?? 'unknown'}\nLatest: ${check.latestVersion}\n\nThe verified release replaces user-local launcher files. Games, settings and compatibility tools are preserved. Restart the launcher to use the update.`, 'Install update')) {
        await launcher.selfUpdate.install(check.release);
        showLauncherCheck({...check, installedVersion: check.latestVersion, updateAvailable: false});
        publishUpdateNotifications(app, protonCheck, driverCheck, notified, false, umuCheck, launcherCheck);
        report(`Linux WoW Launcher ${check.latestVersion} installed. Restart the launcher to use it.`);
    }
}

function checkScheduledUpdates() {
    try {
        if (!busy && !checkingUpdates && updateSchedule.claim()) {
            checkUpdates().catch(error => {
                console.error(error.message);
                report(`Update check failed: ${error.message}`);
            });
        }
    } catch (error) {
        console.error(error.message);
        report(`Update scheduling failed: ${error.message}`);
    }
}

async function updateProton() {
    if (preview)
        throw new Error('Notification previews cannot install software.');
    const check = protonCheck;
    if (!check?.updateAvailable)
        throw new Error('Check for Proton updates first.');
    if (await confirmMaintenance('Install this Proton-CachyOS version?',
        `Installed: ${check.installedVersion ?? 'none'}\nLatest: ${check.latestVersion}\n\nDownloads stay user-local. Earlier Proton versions and game files are retained.`, 'Install update')) {
        await launcher.ensureProton(true, check.release);
        showProtonCheck({...check, installedVersion: launcher.proton.version, updateAvailable: false});
        publishUpdateNotifications(app, protonCheck, driverCheck, notified, false, umuCheck);
        report(`Proton-CachyOS ${launcher.proton.version} is ready.`);
    }
}

async function updateUmu() {
    if (preview)
        throw new Error('Notification previews cannot install software.');
    const check = umuCheck;
    if (!check?.updateAvailable)
        throw new Error('Check UMU updates first.');
    if (await confirmMaintenance('Update portable UMU?',
        `Installed: ${check.installedVersion ?? 'unknown'}\nLatest: ${check.latestVersion}\n\nThe verified download replaces only the launcher-managed UMU files. Game files and the Steam runtime are retained.`, 'Install update')) {
        await launcher.ensureUmu(true, check.release);
        showUmuCheck({...check, installedVersion: check.latestVersion, updateAvailable: false});
        publishUpdateNotifications(app, protonCheck, driverCheck, notified, false, umuCheck);
        report(`UMU ${check.latestVersion} is ready.`);
    }
}

async function updateDriver() {
    if (preview)
        throw new Error('Notification previews cannot update drivers.');
    const check = driverCheck;
    if (!check?.plan)
        throw new Error('Check NVIDIA driver status first.');
    if (await confirmMaintenance('Update NVIDIA using the distro package manager?',
        `${check.plan.description}\n\nAdministrator authorization is required. Kernel packages or other dependencies may change. Secure Boot may require driver-key enrollment using distro tools. Restart afterward if required; this app will not restart the system.`, 'Authorize update')) {
        await drivers.update(check);
        await checkUpdates(true);
    }
}

async function perform(operation, label = 'Working') {
    if (preview) {
        report('Notification preview mode: installation and maintenance are disabled.');
        return;
    }
    if (busy || checkingUpdates)
        return;
    busy = true;
    app.hold();
    report(`${label.replace(/(?:\.\.\.|…)$/, '')}...`);
    const startingRevision = statusRevision;
    refresh();
    try {
        await operation();
    } catch (error) {
        console.error(error.message);
        report(`Error: ${error.message}`);
    } finally {
        if (statusRevision === startingRevision)
            report('Ready.');
        busy = false;
        refresh();
        app.release();
    }
}

async function launch(kind) {
    const {argv, options} = await launcher.prepareKind(kind);
    const process = startProcess(argv, options);
    running.add(process);
    report(`Started ${kind}.${['curseforge-native', 'curseforge-appimage'].includes(kind) ? '' : ' First launch may download the Steam runtime.'}`);
    app.hold();
    finishProcess(process).then(() => reportBackground(`${kind} closed.`), error => {
        console.error(error.message);
        reportBackground(`Error: ${error.message}`);
    }).then(() => {
        launcher.shortcuts();
        refresh();
    }).catch(error => {
        console.error(error.message);
        reportBackground(`Error: ${error.message}`);
    }).finally(() => {
        running.delete(process);
        refresh();
        app.release();
    });
}

async function installCurseForge() {
    const mode = curseforgeModes[curseforgeDropdown.get_selected()];
    if (!mode)
        throw new Error('Select a CurseForge version.');
    const detail = mode.id === 'native' ?
        'The official Ubuntu package and its dependencies will be installed system-wide with administrator authorization. Its package scripts run as root.' :
        mode.id === 'appimage' ?
            'The official Linux AppImage will be stored in your user-local launcher directory. CurseForge officially supports Ubuntu; other distributions may not work.' :
            'The official Windows installer will run through Proton in the launcher-owned prefix. Windows compatibility is not guaranteed.';
    if (await confirmMaintenance('Install CurseForge?',
        `${detail}\n\nThe vendor download is delivered over HTTPS; no independent checksum is supplied. In CurseForge, add each WoW game folder manually if it is not detected.`, 'Install'))
        await launcher.curseforge.install(mode.id);
}

function chooseFolder(parent) {
    const chooser = new Gtk.FileChooserNative({
        title: 'Locate the World of Warcraft install root',
        transient_for: parent, action: Gtk.FileChooserAction.SELECT_FOLDER,
        accept_label: 'Select folder', cancel_label: 'Cancel',
    });
    return new Promise((resolve, reject) => {
        chooser.connect('response', (_dialog, response) => {
            try {
                const filename = response === Gtk.ResponseType.ACCEPT ? chooser.get_file()?.get_path() : null;
                if (response === Gtk.ResponseType.ACCEPT && !filename)
                    throw new Error('Select a local install folder.');
                resolve(filename);
            } catch (error) {
                reject(error);
            } finally {
                chooser.destroy();
            }
        });
        chooser.show();
    });
}

async function chooseWindowsVolume(parent, statusLabel) {
    report('Checking Windows-compatible NTFS drives...');
    const volumes = await launcher.windowsDrives.volumes();
    if (!volumes.length) {
        const message = 'No NTFS drives were detected. Use Browse for a manually mounted or custom location.';
        statusLabel.set_label(message);
        report(message);
        return null;
    }
    const dialog = new Gtk.Dialog({title: 'Windows drives', transient_for: parent, modal: true, default_width: 600});
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Select drive', Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const content = dialog.get_content_area();
    content.set_margin_start(16);
    content.set_margin_end(16);
    content.set_margin_top(16);
    content.set_margin_bottom(16);
    content.set_spacing(12);
    content.append(new Gtk.Label({label: 'Select a Windows NTFS volume. Unmounted drives require confirmation before a read-only mount.',
        xalign: 0, wrap: true}));
    const dropdown = Gtk.DropDown.new_from_strings(volumes.map(volume =>
        `${volume.label} | ${volume.size} | ${volume.device} | ${volume.mountpoints.length ? volume.mountpoints.join(', ') : 'Not mounted'}`));
    content.append(dropdown);
    const selected = await new Promise(resolve => {
        dialog.connect('response', (_dialog, response) => {
            resolve(response === Gtk.ResponseType.ACCEPT ? volumes[dropdown.get_selected()] : null);
            dialog.destroy();
        });
        dialog.present();
    });
    if (!selected)
        return null;
    if (selected.mountpoints.length)
        return selected;
    if (!await confirm('Mount Windows drive read-only?',
        `${selected.label} (${selected.device}, ${selected.size}) will be mounted read-only to find WoW. System authorization may be required. The drive remains mounted until you unmount it.`, 'Mount read-only', parent))
        return null;
    report(`Mounting ${selected.device} read-only...`);
    return launcher.windowsDrives.mountReadOnly(selected);
}

async function chooseInstall() {
    report('Searching Steam, Faugus and UMU prefixes for WoW...');
    const candidates = await launcher.discoverWowInstalls();
    const dialog = new Gtk.Dialog({
        title: 'Existing WoW installations', transient_for: window, modal: true,
        default_width: 760, default_height: 460,
    });
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Browse...', 1001);
    dialog.add_button('Windows drives...', 1002);
    dialog.add_button('Use existing files', Gtk.ResponseType.APPLY);
    dialog.add_button('Move into launcher', Gtk.ResponseType.ACCEPT);
    dialog.add_button('Copy into launcher', 1003);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const content = dialog.get_content_area();
    content.set_spacing(12);
    content.set_margin_start(16);
    content.set_margin_end(16);
    content.set_margin_top(16);
    content.set_margin_bottom(16);
    content.append(new Gtk.Label({
        label: 'Select an install root. Copying or moving includes all editions and shared Data. Use Windows drives to find or mount NTFS volumes, or Browse for custom locations.',
        wrap: true, xalign: 0,
    }));
    const searchStatus = new Gtk.Label({label: '', wrap: true, xalign: 0});
    content.append(searchStatus);
    const legacy = Gtk.DropDown.new_from_strings(['Root-level client: World of Warcraft', 'Root-level client: WoW Forever']);
    content.append(legacy);
    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
    const scroll = new Gtk.ScrolledWindow({vexpand: true, min_content_height: 220});
    scroll.set_child(list);
    content.append(scroll);
    const add = candidate => {
        const row = new Gtk.ListBoxRow();
        row.set_child(new Gtk.Label({
            label: `${candidate.label} | ${Object.keys(candidate.clients).join(', ')}\n${candidate.root}`,
            xalign: 0, wrap: true, margin_top: 10, margin_bottom: 10, margin_start: 10, margin_end: 10,
        }));
        list.append(row);
        return row;
    };
    candidates.forEach(add);
    const update = () => {
        const row = list.get_selected_row();
        const selected = row ? candidates[row.get_index()] : null;
        dialog.set_response_sensitive(Gtk.ResponseType.APPLY, Boolean(selected && !selected.windows));
        dialog.set_response_sensitive(Gtk.ResponseType.ACCEPT, Boolean(selected && !selected.windows));
        dialog.set_response_sensitive(1003, Boolean(selected));
    };
    list.connect('row-selected', update);
    update();
    return new Promise((resolve, reject) => {
        dialog.connect('response', async (_dialog, response) => {
            try {
                if (response === 1001) {
                    const folder = await chooseFolder(dialog);
                    if (folder) {
                        const candidate = launcher.describeWowInstall(folder, 'Located manually',
                            legacy.get_selected() === 1 ? 'forever' : 'wow');
                        candidates.push(candidate);
                        list.select_row(add(candidate));
                    }
                    return;
                }
                if (response === 1002) {
                    for (const id of [1001, 1002, 1003, Gtk.ResponseType.APPLY, Gtk.ResponseType.ACCEPT, Gtk.ResponseType.CANCEL])
                        dialog.set_response_sensitive(id, false);
                    dialog.set_deletable(false);
                    try {
                        const volume = await chooseWindowsVolume(dialog, searchStatus);
                        if (volume) {
                            report(`Searching ${volume.label} for WoW...`);
                            const found = await launcher.windowsDrives.findInstalls(volume);
                            for (const candidate of found) {
                                const existing = candidates.findIndex(item => item.root === candidate.root);
                                if (existing >= 0) {
                                    candidates[existing].windows = true;
                                    list.select_row(list.get_row_at_index(existing));
                                } else {
                                    candidate.windows = true;
                                    candidates.push(candidate);
                                    list.select_row(add(candidate));
                                }
                            }
                            const message = found.length ? `Found ${found.length} Windows WoW installation(s).` :
                                'No WoW installation found in standard folders. Use Browse for a custom location.';
                            searchStatus.set_label(message);
                            report(message);
                        }
                    } finally {
                        for (const id of [1001, 1002, Gtk.ResponseType.CANCEL])
                            dialog.set_response_sensitive(id, true);
                        dialog.set_deletable(true);
                        update();
                    }
                    return;
                }
                const row = list.get_selected_row();
                if ([Gtk.ResponseType.APPLY, Gtk.ResponseType.ACCEPT, 1003].includes(response) && row) {
                    const candidate = candidates[row.get_index()];
                    resolve({
                        candidate: launcher.describeWowInstall(candidate.root, candidate.label,
                            legacy.get_selected() === 1 ? 'forever' : 'wow'),
                        rootKind: legacy.get_selected() === 1 ? 'forever' : 'wow',
                        operation: response === 1003 ? 'copy' : response === Gtk.ResponseType.ACCEPT ? 'move' : 'use',
                    });
                } else {
                    resolve(null);
                }
                dialog.destroy();
            } catch (error) {
                dialog.destroy();
                reject(error);
            }
        });
        dialog.present();
    });
}

async function locateOrMove() {
    const choice = await chooseInstall();
    if (!choice) {
        report('Cancelled. No files were changed.');
        return;
    }
    if (choice.operation === 'use') {
        launcher.setClients(choice.candidate.clients);
        report('Existing WoW files selected. Shortcuts and Archon discovery paths updated.');
        return;
    }
    const plan = await launcher.planWowMove(choice.candidate.root, choice.rootKind);
    if (choice.operation === 'copy') {
        if (await confirmMaintenance('Copy this entire WoW install?',
            `From: ${plan.source}\nTo: ${plan.destination}\n\nAll editions, shared Data, addons and settings will be copied. The source will not be moved or deleted. Installs containing symbolic links cannot be copied. Destinations are never merged or overwritten.`, 'Copy'))
            await launcher.copyWowInstall(plan.source, choice.rootKind);
        return;
    }
    if (await confirmMaintenance('Move this entire WoW install?',
        `From: ${plan.source}\nTo: ${plan.destination}\n\nAll files and editions in this folder will move. A symlink will remain at the old path for existing launchers. Destinations are never merged or overwritten.`, 'Move')) {
        await launcher.moveWowInstall(plan.source, choice.rootKind);
    }
}

async function restoreSettings(kind) {
    const backups = launcher.settingsBackups(kind);
    if (!backups.length)
        throw new Error('No saved settings backups exist for this client.');
    const dialog = new Gtk.Dialog({title: 'Restore WoW settings', transient_for: window, modal: true, default_width: 640});
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Select backup', Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const dropdown = Gtk.DropDown.new_from_strings(backups.map(backup => `${backup.createdAt} | ${backup.source}`));
    dialog.get_content_area().append(dropdown);
    const backup = await new Promise(resolve => {
        dialog.connect('response', (_dialog, response) => {
            resolve(response === Gtk.ResponseType.ACCEPT ? backups[dropdown.get_selected()].folder : null);
            dialog.destroy();
        });
        dialog.present();
    });
    if (backup && await confirmMaintenance('Restore WoW settings and addons?',
        `Backup: ${backup}\n\nWTF and Interface folders in the selected client will be replaced. Current settings are backed up first.`, 'Restore'))
        await launcher.restoreWowSettings(kind, backup);
}

async function uninstall() {
    const dialog = new Gtk.MessageDialog({
        transient_for: window, modal: true, message_type: Gtk.MessageType.WARNING,
        text: 'Uninstall Linux WoW Launcher?',
        secondary_text: 'Remove the app and its shortcuts, or also permanently delete its managed Proton, UMU, Battle.net, Archon, game files, backups and settings. External game folders and system packages are kept.',
    });
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Remove app only', 1);
    dialog.add_button('Remove app and data', 2);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const choice = await new Promise(resolve => {
        dialog.connect('response', (_dialog, response) => {
            dialog.destroy();
            resolve(response);
        });
        dialog.present();
    });
    if (choice !== 1 && choice !== 2) {
        report('Cancelled. No files were changed.');
        return;
    }
    const runtime = launcher.umuRuntimeRoot();
    const removeRuntime = await confirm('Also remove the shared UMU runtime cache?',
        `Runtime directories under: ${runtime}\n\nOther launchers may use these Steam runtimes and may need to download them again. UMU compatibility tools are kept. Choose Cancel to keep the runtimes.`, 'Remove shared cache');
    const removeData = choice === 2;
    const scope = removeData ?
        `Permanently delete launcher-managed Proton, UMU, the Wine prefix, Battle.net, Archon, games and backups under:\n${ROOT}\n\nLauncher settings under ${GLib.get_user_config_dir()}/linux-wow-launcher will also be deleted. This includes moved WoW installs and their settings/addons. Old-location symlinks to those installs will no longer work.` :
        `Keep launcher data, games and backups under:\n${ROOT}\n\nKeep launcher settings under ${GLib.get_user_config_dir()}/linux-wow-launcher.`;
    if (!await confirmMaintenance('Confirm uninstall',
        `${scope}\n\n${removeRuntime ? `Also permanently remove the shared UMU Steam runtime directories under: ${runtime}` : 'Keep the shared UMU runtime cache.'}\n\nThe app, its command and desktop shortcuts will be removed. External game folders and system packages are not removed.`, 'Uninstall'))
        return;
    await launcher.uninstall(removeData, removeRuntime);
    const completed = new Gtk.MessageDialog({
        transient_for: window, modal: true, message_type: Gtk.MessageType.INFO,
        text: 'Linux WoW Launcher was uninstalled.',
        secondary_text: 'The application will now close.', buttons: Gtk.ButtonsType.CLOSE,
    });
    await new Promise(resolve => {
        completed.connect('response', () => {
            completed.destroy();
            resolve();
        });
        completed.present();
    });
    app.quit();
}

function menus() {
    const add = (section, name, label, operation, kind, maintenance = true) => {
        const action = new Gio.SimpleAction({name});
        action.connect('activate', () => perform(operation, label));
        app.add_action(action);
        if (maintenance)
            maintenanceActions.push([action, kind]);
        else
            itemActions.push(action);
        section.append(label, `app.${name}`);
    };
    const battleNet = new Gio.Menu();
    add(battleNet, 'reset-battlenet', 'Reset Battle.net configs and state...', async () => {
        if (await confirmMaintenance('Reset Battle.net?',
            'Permanently wipe Battle.net login state, settings, caches, Agent state and Battle.net-specific registry keys in the managed prefix. Keep launcher binaries, WoW files and WoW settings.', 'Reset'))
            await launcher.resetBattleNet();
    }, 'battlenet');
    add(battleNet, 'reinstall-battlenet', 'Reset and reinstall Battle.net...', async () => {
        if (await confirmMaintenance('Reset and reinstall Battle.net?',
            'Download the latest installer, wipe Battle.net configs/state and remove its launcher binaries. WoW game files and settings are preserved. Complete the new Windows installer.', 'Reinstall'))
            await launcher.installBattleNet(true);
    }, 'battlenet');
    const games = {};
    for (const [kind, label] of [['wow', 'WoW'], ['forever', 'WoW Forever']]) {
        const game = new Gio.Menu();
        games[kind] = game;
        add(game, `select-${kind}`, `Select ${label} .exe...`, () => chooseClient(kind), null, false);
        add(game, `backup-${kind}`, `Back up ${label} settings`, async () => {
            await launcher.backupWowSettings(kind);
        }, kind);
        add(game, `restore-${kind}`, `Restore ${label} settings...`, () => restoreSettings(kind), kind);
        add(game, `delete-${kind}`, `Delete ${label} game files...`, async () => {
            const root = await launcher.wowInstallRoot(kind);
            if (await confirmMaintenance('Permanently delete this WoW install?',
                `Folder: ${root}\n\nALL contents of this folder will be deleted, including shared Data, every edition, settings and addons. Back up settings first if needed. Stored settings backups outside this folder are kept. Use Battle.net to install the game again.`, 'Delete files'))
                await launcher.deleteWowFiles(kind, root);
        }, kind);
    }
    const curseforge = new Gio.Menu();
    add(curseforge, 'locate-curseforge', 'Locate Windows CurseForge...', chooseCurseForge, null, false);
    const application = new Gio.Menu();
    add(application, 'recreate-shortcuts', 'Recreate desktop icons', () => launcher.recreateShortcuts());
    const updates = new Gio.Menu();
    checkUpdatesAction = new Gio.SimpleAction({name: 'check-updates'});
    checkUpdatesAction.connect('activate', () => {
        if (checkingUpdates || busy)
            return;
        if (!preview) {
            try {
                updateSchedule.claim(undefined, true);
            } catch (error) {
                console.error(error.message);
                report(`Update scheduling failed: ${error.message}`);
            }
        }
        checkUpdates().catch(error => {
            console.error(error.message);
            report(`Update check failed: ${error.message}`);
        });
    });
    app.add_action(checkUpdatesAction);
    updates.append('Check launcher, Proton, UMU and NVIDIA updates', 'app.check-updates');
    for (const [name, kind, label] of [
        ['show-update-details', 'all', 'View update details'],
        ['show-launcher-updates', 'launcher', null],
        ['show-proton-updates', 'proton', null], ['show-umu-updates', 'umu', null], ['show-driver-updates', 'driver', null],
    ]) {
        const action = new Gio.SimpleAction({name});
        action.connect('activate', () => showUpdateDetails(kind));
        app.add_action(action);
        detailActions.push(action);
        if (label)
            updates.append(label, `app.${name}`);
    }
    application.append_section(null, updates);
    const removal = new Gio.Menu();
    add(removal, 'uninstall', 'Uninstall Linux WoW Launcher...', uninstall);
    application.append_section(null, removal);
    return {battleNet, games, curseforge, application};
}

function menuButton(model, tooltip, icon = 'view-more-symbolic') {
    const widget = new Gtk.MenuButton({icon_name: icon, tooltip_text: tooltip, menu_model: model});
    widget.update_property([Gtk.AccessibleProperty.LABEL], [tooltip]);
    return widget;
}

function sectionBox() {
    return new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 8,
        margin_top: 8, margin_bottom: 8, margin_start: 10, margin_end: 10});
}

function sectionTitle(label) {
    const title = new Gtk.Label({label, xalign: 0, hexpand: true});
    title.add_css_class('heading');
    return title;
}

function button(label, operation, kind) {
    const widget = new Gtk.Button({label});
    widget.connect('clicked', () => perform(operation, label));
    if (kind)
        launchControls.push([widget, kind]);
    else
        controls.push(widget);
    return widget;
}

function variantRow(id, label) {
    const row = new Gtk.Box({spacing: 10});
    row.append(new Gtk.Label({label, xalign: 0}));
    const dropdown = Gtk.DropDown.new_from_strings(['No installed clients detected']);
    dropdown.set_hexpand(true);
    row.append(dropdown);
    const group = {id, row, dropdown, kinds: []};
    group.button = button('Launch', () => launch(group.kinds[dropdown.get_selected()]));
    row.append(group.button);
    variantGroups.push(group);
    return row;
}

function chooseClient(kind) {
    const chooser = new Gtk.FileChooserNative({
        title: `Select ${kind === 'wow' ? 'World of Warcraft' : 'World of Warcraft Forever'} executable`,
        transient_for: window, action: Gtk.FileChooserAction.OPEN,
        accept_label: 'Select', cancel_label: 'Cancel',
    });
    const filter = new Gtk.FileFilter();
    filter.set_name('Windows executable (*.exe)');
    filter.add_pattern('*.exe');
    filter.add_pattern('*.EXE');
    chooser.add_filter(filter);
    return new Promise((resolve, reject) => {
        chooser.connect('response', (_dialog, response) => {
            try {
                if (response === Gtk.ResponseType.ACCEPT) {
                    const filename = chooser.get_file()?.get_path();
                    if (!filename)
                        throw new Error('Select a local file.');
                    launcher.setClient(kind, filename);
                    report('Client saved; desktop shortcut and Archon discovery path configured.');
                }
                resolve();
            } catch (error) {
                reject(error);
            } finally {
                chooser.destroy();
            }
        });
        chooser.show();
    });
}

function chooseCurseForge() {
    const chooser = new Gtk.FileChooserNative({
        title: 'Select CurseForge.exe in the launcher Wine prefix',
        transient_for: window, action: Gtk.FileChooserAction.OPEN,
        accept_label: 'Select', cancel_label: 'Cancel',
    });
    return new Promise((resolve, reject) => {
        chooser.connect('response', (_dialog, response) => {
            try {
                if (response === Gtk.ResponseType.ACCEPT) {
                    const filename = chooser.get_file()?.get_path();
                    if (!filename)
                        throw new Error('Select a local file.');
                    launcher.setCurseforgeWindows(filename);
                    report('Windows CurseForge executable saved.');
                }
                resolve();
            } catch (error) {
                reject(error);
            } finally {
                chooser.destroy();
            }
        });
        chooser.show();
    });
}

app.connect('activate', () => {
    if (window) {
        window.present();
        return;
    }
    launcher = new Launcher(report, confirmPackages);
    updateSchedule = new UpdateSchedule();
    drivers = new DriverUpdates(launcher);
    window = new Gtk.ApplicationWindow({
        application: app, title: 'Linux WoW Launcher', default_width: 620,
    });
    window.set_icon_name(launcherIconName());
    const menuModels = menus();
    const header = new Gtk.HeaderBar();
    const applicationMenu = menuButton(menuModels.application, 'Application menu', 'open-menu-symbolic');
    interactiveAreas.push(applicationMenu);
    header.pack_end(applicationMenu);
    window.set_titlebar(header);
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: 8,
        margin_top: 12, margin_bottom: 12, margin_start: 16, margin_end: 16,
    });
    const battleNetFrame = new Gtk.Frame();
    interactiveAreas.push(battleNetFrame);
    const battleNetBox = sectionBox();
    battleNetFrame.set_child(battleNetBox);
    const battleNetRow = new Gtk.Box({spacing: 10});
    battleNetRow.append(sectionTitle('Battle.net'));
    battleNetRow.append(button('Install Battle.net', () => launcher.installBattleNet()));
    battleNetRow.append(button('Launch', () => launch('battlenet'), 'battlenet'));
    const battleNetMenu = menuButton(menuModels.battleNet, 'Battle.net actions');
    battleNetRow.append(battleNetMenu);
    battleNetBox.append(battleNetRow);
    box.append(battleNetFrame);
    const gameFrame = new Gtk.Frame();
    interactiveAreas.push(gameFrame);
    const gameBox = sectionBox();
    gameFrame.set_child(gameBox);
    const gameHeading = new Gtk.Box({spacing: 10});
    gameHeading.append(sectionTitle('World of Warcraft'));
    gameHeading.append(button('Find / locate...', locateOrMove));
    gameBox.append(gameHeading);
    const gameMenus = {};
    const gameRows = {};
    for (const [label, kind] of [
        ['Retail', 'wow'],
        ['Forever', 'forever'],
    ]) {
        const row = new Gtk.Box({spacing: 10});
        gameRows[kind] = row;
        row.append(new Gtk.Label({label, xalign: 0, hexpand: true}));
        row.append(button('Launch', () => launch(kind), kind));
        gameMenus[kind] = menuButton(menuModels.games[kind], `${label} actions`);
        row.append(gameMenus[kind]);
        gameBox.append(row);
        gameBox.append(variantRow(kind === 'wow' ? 'retail' : 'forever', `${label} editions`));
    }
    gameBox.append(variantRow('classic', 'Classic'));
    gameBox.append(variantRow('other', 'Other editions'));
    testClientsCheckbox = new Gtk.CheckButton({label: 'Show PTR / Beta clients', active: launcher.settings.showTestClients === true});
    testClientsCheckbox.connect('toggled', () => {
        if (restoringTestClients)
            return;
        try {
            launcher.setShowTestClients(testClientsCheckbox.get_active());
        } catch (error) {
            console.error(error.message);
            report(`Could not change test client visibility: ${error.message}`);
            restoringTestClients = true;
            testClientsCheckbox.set_active(launcher.settings.showTestClients === true);
            restoringTestClients = false;
        }
        refresh();
    });
    controls.push(testClientsCheckbox);
    gameBox.append(testClientsCheckbox);
    gameBox.append(variantRow('test', 'PTR / Beta'));
    box.append(gameFrame);
    const externalApps = new Gtk.Frame({label: 'External Apps'});
    interactiveAreas.push(externalApps);
    const externalBox = sectionBox();
    externalApps.set_child(externalBox);
    const curseforgeRow = new Gtk.Box({spacing: 10});
    curseforgeRow.append(new Gtk.Label({label: 'CurseForge', xalign: 0}));
    curseforgeModes = launcher.curseforge.modes();
    curseforgeDropdown = Gtk.DropDown.new_from_strings(curseforgeModes.map(mode => mode.label));
    curseforgeDropdown.set_hexpand(true);
    curseforgeDropdown.connect('notify::selected', () => refresh());
    curseforgeRow.append(curseforgeDropdown);
    curseforgeRow.append(button('Install', installCurseForge));
    curseforgeLaunchButton = button('Launch', () => launch(`curseforge-${curseforgeModes[curseforgeDropdown.get_selected()].id}`));
    curseforgeRow.append(curseforgeLaunchButton);
    const curseforgeMenu = menuButton(menuModels.curseforge, 'CurseForge actions');
    curseforgeRow.append(curseforgeMenu);
    externalBox.append(curseforgeRow);
    const archonRow = new Gtk.Box({spacing: 10});
    archonRow.append(new Gtk.Label({label: 'Archon (Windows)', xalign: 0, hexpand: true}));
    archonRow.append(button('Install / update Archon', () => launcher.installArchon()));
    archonRow.append(button('Launch', () => launch('archon'), 'archon'));
    externalBox.append(archonRow);
    box.append(externalApps);
    launcherNotice = updateNotice(updateLauncher, 'launcher');
    launcherUpdateButton = launcherNotice.action;
    box.append(launcherNotice.bar);
    protonNotice = updateNotice(updateProton, 'proton');
    umuNotice = updateNotice(updateUmu, 'umu');
    driverNotice = updateNotice(updateDriver, 'driver');
    protonUpdateButton = protonNotice.action;
    umuUpdateButton = umuNotice.action;
    driverUpdateButton = driverNotice.action;
    box.append(protonNotice.bar);
    box.append(umuNotice.bar);
    box.append(driverNotice.bar);
    interactiveAreas.push(launcherNotice.bar, protonNotice.bar, umuNotice.bar, driverNotice.bar);
    status = new Gtk.Label({
        label: preview ? 'Notification preview only. No downloads or system changes. Recheck from the application menu to repeat the toasts.' :
            'Ready. Install Battle.net to get started. Downloads happen only when requested.',
        xalign: 0, wrap: true, selectable: true,
    });
    progress = new Gtk.ProgressBar({hexpand: true, opacity: 0, pulse_step: 0.1});
    progress.update_property([Gtk.AccessibleProperty.LABEL], ['Operation in progress; duration unknown']);
    const footer = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 4,
        margin_bottom: 12, margin_start: 16, margin_end: 16});
    footer.append(status);
    footer.append(progress);
    const scroll = new Gtk.ScrolledWindow({hscrollbar_policy: Gtk.PolicyType.NEVER,
        vscrollbar_policy: Gtk.PolicyType.AUTOMATIC, propagate_natural_height: true, vexpand: true});
    scroll.set_child(box);
    const layout = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    layout.append(scroll);
    layout.append(footer);
    window.set_child(layout);
    const adjustment = scroll.get_vadjustment();
    let previousContentHeight = 0;
    let resizePending = false;
    adjustment.connect('changed', () => {
        const height = adjustment.get_upper();
        const grew = height > previousContentHeight;
        previousContentHeight = height;
        if (!grew || resizePending || !window.get_visible())
            return;
        resizePending = true;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            resizePending = false;
            const overflow = adjustment.get_upper() - adjustment.get_page_size();
            if (overflow > 0 && !window.is_maximized() && !window.is_fullscreen()) {
                const [width, height] = window.get_default_size();
                window.set_default_size(width, height + Math.ceil(overflow));
            }
            return GLib.SOURCE_REMOVE;
        });
    });
    window.connect('close-request', () => {
        if (busy) {
            report('Wait for setup to finish before closing the window.');
            return true;
        }
        return false;
    });
    refresh();
    window.present();
    if (!preview && !smokeTest) {
        try {
            launcher.shortcuts();
        } catch (error) {
            console.error(error.message);
            report(`Could not create desktop shortcuts: ${error.message}`);
        }
    }
    if (preview)
        checkUpdates().catch(error => report(`Notification preview failed: ${error.message}`));
    if (smokeTest) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (!window.get_visible())
                throw new Error('GTK window did not open.');
            const adjustment = scroll.get_vadjustment();
            const monitor = window.get_display().get_monitor_at_surface(window.get_surface());
            const [, naturalHeight] = box.measure(Gtk.Orientation.VERTICAL, scroll.get_width());
            print(`Window sizing: content=${naturalHeight}, viewport=${adjustment.get_page_size()}, total=${adjustment.get_upper()}, monitor=${monitor?.get_geometry().height ?? 0}`);
            if (externalApps.get_label() !== 'External Apps' || externalApps.get_child() !== externalBox ||
                externalBox.get_first_child() !== curseforgeRow || curseforgeRow.get_next_sibling() !== archonRow)
                throw new Error('External Apps must group CurseForge above Archon.');
            for (const name of ['reset-battlenet', 'reinstall-battlenet', 'select-wow', 'select-forever',
                'backup-wow', 'restore-wow', 'delete-wow', 'backup-forever', 'restore-forever', 'delete-forever',
                'locate-curseforge', 'recreate-shortcuts', 'uninstall', 'check-updates']) {
                if (!app.lookup_action(name))
                    throw new Error(`Utility action is missing: ${name}`);
            }
            const menuActions = model => {
                const actions = [];
                for (let i = 0; i < model.get_n_items(); i++) {
                    const action = model.get_item_attribute_value(i, Gio.MENU_ATTRIBUTE_ACTION, null);
                    if (action)
                        actions.push(action.deep_unpack());
                    const section = model.get_item_link(i, Gio.MENU_LINK_SECTION);
                    if (section)
                        actions.push(...menuActions(section));
                }
                return actions;
            };
            for (const [widget, expected, parent] of [
                [battleNetMenu, ['reset-battlenet', 'reinstall-battlenet'], battleNetRow],
                [gameMenus.wow, ['select-wow', 'backup-wow', 'restore-wow', 'delete-wow'], gameRows.wow],
                [gameMenus.forever, ['select-forever', 'backup-forever', 'restore-forever', 'delete-forever'], gameRows.forever],
                [curseforgeMenu, ['locate-curseforge'], curseforgeRow],
                [applicationMenu, ['recreate-shortcuts', 'check-updates', 'show-update-details', 'uninstall'], header],
            ]) {
                if (!widget.is_ancestor(parent) ||
                    menuActions(widget.get_menu_model()).join() !== expected.map(name => `app.${name}`).join())
                    throw new Error(`${widget.get_tooltip_text()} has incorrect actions or placement.`);
                widget.popup();
                if (!widget.get_popover()?.get_visible())
                    throw new Error(`${widget.get_tooltip_text()} did not open.`);
                widget.popdown();
            }
            if (!preview) {
                const originalExecutable = launcher.executable;
                launcher.executable = kind => kind === 'wow' ? '/fixture/Wow.exe' : originalExecutable.call(launcher, kind);
                refresh();
                if (!app.lookup_action('backup-wow').get_enabled() || !app.lookup_action('select-wow').get_enabled() ||
                    !app.lookup_action('locate-curseforge').get_enabled())
                    throw new Error('Available item actions must be enabled.');
                const runningFixture = {};
                running.add(runningFixture);
                refresh();
                if (app.lookup_action('backup-wow').get_enabled() || !app.lookup_action('select-wow').get_enabled())
                    throw new Error('Running applications must disable maintenance without disabling client selection.');
                running.delete(runningFixture);
                launcher.executable = originalExecutable;
                refresh();
                const originalVariants = launcher.wowVariants;
                const originalToggle = launcher.setShowTestClients;
                const previousTestSetting = launcher.settings.showTestClients;
                launcher.wowVariants = () => [
                    {kind: 'wow-classic_era', label: 'WoW Classic Era', executable: '/game/WowClassic.exe'},
                    {kind: 'wow-classic_anniversary', label: 'WoW Classic Anniversary', executable: '/game/WowClassic.exe'},
                    {kind: 'wow-retail_ptr', label: 'WoW Retail PTR', executable: '/game/WowT.exe'},
                    {kind: 'wow-classic_beta', label: 'WoW Classic Beta', executable: '/game/WowClassicB.exe'},
                    {kind: 'wow-future', label: 'WoW Future', executable: '/game/Wow.exe'},
                ];
                launcher.setShowTestClients = show => { launcher.settings.showTestClients = show; };
                testClientsCheckbox.set_active(false);
                refresh();
                const classic = variantGroups.find(group => group.id === 'classic');
                const test = variantGroups.find(group => group.id === 'test');
                const other = variantGroups.find(group => group.id === 'other');
                if (classic.kinds.length !== 2 || !classic.button.get_sensitive() ||
                    test.row.get_visible() || other.kinds.join() !== 'wow-future')
                    throw new Error('Production WoW editions are not grouped correctly.');
                testClientsCheckbox.set_active(true);
                if (!test.row.get_visible() || test.kinds.length !== 2 || !test.button.get_sensitive())
                    throw new Error('PTR / Beta toggle did not reveal detected test clients.');
                testClientsCheckbox.set_active(false);
                if (test.row.get_visible())
                    throw new Error('PTR / Beta toggle did not hide test clients.');
                launcher.wowVariants = originalVariants;
                launcher.setShowTestClients = originalToggle;
                if (previousTestSetting === undefined)
                    delete launcher.settings.showTestClients;
                else
                    launcher.settings.showTestClients = previousTestSetting;
                restoringTestClients = true;
                testClientsCheckbox.set_active(previousTestSetting === true);
                restoringTestClients = false;
                refresh();
                const fixture = notificationPreview('proton');
                showProtonCheck(fixture.proton);
                if (!protonNotice.bar.get_revealed())
                    throw new Error('Proton update notice did not appear.');
                protonNotice.bar.emit('response', Gtk.ResponseType.CLOSE);
                if (protonNotice.bar.get_visible())
                    throw new Error('Update notice did not dismiss.');
                showProtonCheck({...fixture.proton, updateAvailable: false});
                if (protonNotice.bar.get_visible())
                    throw new Error('Up-to-date Proton should not show an update notice.');
                app.lookup_action('uninstall').activate(null);
                const windows = Gtk.Window.get_toplevels();
                const uninstallDialog = Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                    .find(item => item instanceof Gtk.MessageDialog && item.text === 'Uninstall Linux WoW Launcher?');
                if (!uninstallDialog)
                    throw new Error('Uninstall confirmation did not open.');
                uninstallDialog.response(Gtk.ResponseType.CANCEL);
            } else {
                if (launcherNotice.bar.get_visible() !== Boolean(preview.launcherError || preview.launcher?.updateAvailable))
                    throw new Error('Unexpected launcher preview notice visibility.');
                if (protonNotice.bar.get_visible() !== Boolean(preview.protonError || preview.proton.updateAvailable))
                    throw new Error('Unexpected Proton preview notice visibility.');
                if (umuNotice.bar.get_visible() !== Boolean(preview.umuError || preview.umu.updateAvailable))
                    throw new Error('Unexpected UMU preview notice visibility.');
                if (launcherUpdateButton.get_sensitive() || driverUpdateButton.get_sensitive() || protonUpdateButton.get_sensitive() || umuUpdateButton.get_sensitive())
                    throw new Error('Preview update actions must be disabled.');
                if (variantGroups.some(group => group.button.get_sensitive()) || curseforgeLaunchButton.get_sensitive() ||
                    controls.some(control => control.get_sensitive()) || itemActions.some(action => action.get_enabled()))
                    throw new Error('Preview installation, launch and maintenance controls must be disabled.');
                if (!preview.driver?.plan && driverUpdateButton.get_visible())
                    throw new Error('Advisory-only previews must not show a driver update action.');
                if (app.lookup_action('uninstall').get_enabled())
                    throw new Error('Preview mode must disable uninstall.');
            }
            if (!preview) {
                const originalDiscover = launcher.discoverWowInstalls;
                const originalDescribe = launcher.describeWowInstall;
                const originalVolumes = launcher.windowsDrives.volumes;
                const originalFind = launcher.windowsDrives.findInstalls;
                const originalMount = launcher.windowsDrives.mountReadOnly;
                const candidate = {root: '/fixture/World of Warcraft', label: 'Windows fixture',
                    clients: {wow: '/fixture/World of Warcraft/_retail_/Wow.exe'}};
                let volumeChecks = 0;
                let mountRequests = 0;
                launcher.discoverWowInstalls = async () => [];
                launcher.describeWowInstall = () => candidate;
                launcher.windowsDrives.volumes = async () => {
                    volumeChecks++;
                    return [{device: '/dev/fixture', label: 'Windows fixture', size: '1T', mountpoints: ['/fixture']}];
                };
                launcher.windowsDrives.findInstalls = async () => [candidate];
                launcher.windowsDrives.mountReadOnly = async () => { mountRequests++; };
                const idle = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }));
                const dialogByTitle = title => {
                    const windows = Gtk.Window.get_toplevels();
                    return Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                        .find(item => item instanceof Gtk.Dialog && item.get_title() === title);
                };
                const checkPicker = async () => {
                    try {
                        await idle();
                        let finishOperation;
                        const task = perform(() => new Promise(resolve => { finishOperation = resolve; }), 'Test operation');
                        if (progress.get_opacity() !== 1 || !progressTimer || status.get_label() !== 'Test operation...' ||
                            interactiveAreas.some(area => area.get_sensitive()) ||
                            detailActions.some(action => action.get_enabled()) ||
                            maintenanceActions.some(([action]) => action.get_enabled()) ||
                            itemActions.some(action => action.get_enabled()) || checkUpdatesAction.get_enabled())
                            throw new Error('Processing must show progress and disable every interactive area.');
                        let overlapping = false;
                        await perform(() => { overlapping = true; });
                        if (overlapping)
                            throw new Error('A second operation must not start while processing.');
                        report('Test operation in progress.');
                        reportBackground('A launched application closed.');
                        if (status.get_label() !== 'Test operation in progress.')
                            throw new Error('Background process messages must not replace active progress.');
                        finishOperation();
                        await task;
                        if (progress.get_opacity() !== 0 || progressTimer || !applicationMenu.get_sensitive() ||
                            !gameFrame.get_sensitive() ||
                            status.get_label() !== 'Test operation in progress.\nA launched application closed.')
                            throw new Error('Finishing processing must restore controls and preserve status.');
                        await perform(async () => { throw new Error('simulated operation failure'); }, 'Test failure');
                        if (progress.get_opacity() !== 0 || !applicationMenu.get_sensitive() ||
                            status.get_label() !== 'Error: simulated operation failure')
                            throw new Error('A failed operation must stop progress, restore controls and show its error.');
                        const originalLauncherCheck = launcher.selfUpdate.check;
                        const originalProtonCheck = launcher.checkProtonUpdate;
                        const originalUmuCheck = launcher.checkUmuUpdate;
                        const originalDriverCheck = drivers.check;
                        const updateFixture = notificationPreview('up-to-date');
                        let finishCheck;
                        launcher.selfUpdate.check = () => new Promise(resolve => { finishCheck = resolve; });
                        launcher.checkProtonUpdate = async () => updateFixture.proton;
                        launcher.checkUmuUpdate = async () => updateFixture.umu;
                        drivers.check = async () => updateFixture.driver;
                        try {
                            const check = checkUpdates();
                            if (progress.get_opacity() !== 1 || !checkingUpdates ||
                                interactiveAreas.some(area => area.get_sensitive()) ||
                                maintenanceActions.some(([action]) => action.get_enabled()) ||
                                itemActions.some(action => action.get_enabled()) || checkUpdatesAction.get_enabled())
                                throw new Error('Update checks must show progress and disable controls.');
                            overlapping = false;
                            await perform(() => { overlapping = true; });
                            if (overlapping)
                                throw new Error('An operation must not start during an update check.');
                            finishCheck(updateFixture.launcher);
                            await check;
                            if (progress.get_opacity() !== 0 || !applicationMenu.get_sensitive() ||
                                status.get_label() !== 'Update checks complete.')
                                throw new Error('Update checks must restore controls when finished.');
                            launcher.selfUpdate.check = async () => { throw new Error('simulated update check failure'); };
                            await checkUpdates();
                            if (progress.get_opacity() !== 0 || !applicationMenu.get_sensitive() ||
                                status.get_label() !== 'Some update checks failed. See the notices for details.' ||
                                !launcherNotice.bar.get_visible())
                                throw new Error('Failed update checks must restore controls and show their failure.');
                            launcher.selfUpdate.check = async () => updateFixture.launcher;
                            await perform(async () => {
                                await checkUpdates(true);
                                if (progress.get_opacity() !== 1 || interactiveAreas.some(area => area.get_sensitive()))
                                    throw new Error('Nested update checks must not end the active operation.');
                            }, 'Nested update check');
                            if (progress.get_opacity() !== 0 || !applicationMenu.get_sensitive())
                                throw new Error('Nested update checks must restore controls after the operation.');
                        } finally {
                            launcher.selfUpdate.check = originalLauncherCheck;
                            launcher.checkProtonUpdate = originalProtonCheck;
                            launcher.checkUmuUpdate = originalUmuCheck;
                            drivers.check = originalDriverCheck;
                        }
                        const choice = chooseInstall();
                        await idle();
                        const picker = dialogByTitle('Existing WoW installations');
                        if (!picker?.get_widget_for_response(1002)?.get_sensitive() || !picker.get_widget_for_response(1003))
                            throw new Error('Windows drive and copy actions are missing.');
                        if (volumeChecks || mountRequests)
                            throw new Error('Windows drives must not be checked or mounted automatically.');
                        picker.response(1002);
                        await idle();
                        const driveDialog = dialogByTitle('Windows drives');
                        if (!driveDialog)
                            throw new Error('Windows drive picker did not open.');
                        driveDialog.response(Gtk.ResponseType.ACCEPT);
                        await idle();
                        if (!picker.get_widget_for_response(1003).get_sensitive() ||
                            picker.get_widget_for_response(Gtk.ResponseType.ACCEPT).get_sensitive() ||
                            picker.get_widget_for_response(Gtk.ResponseType.APPLY).get_sensitive())
                            throw new Error('Windows installations must offer copy without move or direct use.');
                        picker.response(1003);
                        if ((await choice)?.operation !== 'copy')
                            throw new Error('Windows picker did not return the copy action.');
                        launcher.windowsDrives.volumes = async () => [{device: '/dev/fixture', label: 'Windows fixture',
                            size: '1T', mountpoints: []}];
                        const cancelled = chooseInstall();
                        await idle();
                        const secondPicker = dialogByTitle('Existing WoW installations');
                        secondPicker.response(1002);
                        await idle();
                        dialogByTitle('Windows drives').response(Gtk.ResponseType.ACCEPT);
                        await idle();
                        const windows = Gtk.Window.get_toplevels();
                        const confirmation = Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                            .find(item => item instanceof Gtk.MessageDialog && item.text === 'Mount Windows drive read-only?');
                        if (!confirmation)
                            throw new Error('Unmounted Windows drives must request confirmation.');
                        confirmation.response(Gtk.ResponseType.CANCEL);
                        await idle();
                        if (mountRequests)
                            throw new Error('Declining a Windows mount must not mount the drive.');
                        secondPicker.response(Gtk.ResponseType.CANCEL);
                        if (await cancelled)
                            throw new Error('Cancelling the picker must not select an installation.');
                    } finally {
                        launcher.discoverWowInstalls = originalDiscover;
                        launcher.describeWowInstall = originalDescribe;
                        launcher.windowsDrives.volumes = originalVolumes;
                        launcher.windowsDrives.findInstalls = originalFind;
                        launcher.windowsDrives.mountReadOnly = originalMount;
                    }
                };
                checkPicker().then(() => {
                    print('GTK window, Windows copy picker and update notices verified.');
                    app.quit();
                }, error => {
                    logError(error);
                    imports.system.exit(1);
                });
            } else {
                print('GTK window, contextual menus and update notices verified.');
                app.quit();
            }
            return GLib.SOURCE_REMOVE;
        });
    } else if (!preview) {
        checkScheduledUpdates();
        GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            checkScheduledUpdates();
            return GLib.SOURCE_CONTINUE;
        });
    }
});

if (args[0] === '--launch') {
    let failed = false;
    await Promise.resolve().then(async () => {
        const backend = new Launcher(report, confirmPackages);
        const {argv, options} = await backend.prepareKind(args[1]);
        await backend.run(argv, options);
        backend.shortcuts();
    }).catch(error => {
        failed = true;
        console.error(error.message);
        const notification = new Gio.Notification();
        notification.set_title('Linux WoW Launcher');
        notification.set_body(error.message);
        app.register(null);
        app.send_notification('launch-error', notification);
    });
    if (failed)
        imports.system.exit(1);
} else {
    if (smokeTest) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60000, () => {
            printerr('GTK smoke test did not complete.');
            imports.system.exit(1);
        });
    }
    app.run([]);
}
