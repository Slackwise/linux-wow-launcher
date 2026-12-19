import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {APP_ID, ROOT, Launcher, startProcess, finishProcess} from './core.js';
import {DriverUpdates} from './drivers.js';
import {notificationPreview, publishUpdateNotifications} from './notifications.js';
import {UpdateSchedule} from './update-schedule.js';

const args = ARGV;
const smokeTest = args.includes('--smoke-test');
const previewArgument = args.find(arg => arg.startsWith('--test-update-notifications='));
const previewScenario = previewArgument?.slice('--test-update-notifications='.length);
const preview = previewArgument ? notificationPreview(previewScenario) : null;
if ((args[0] === '--launch' && args.length !== 2) ||
    (args[0] !== '--launch' && args.some(arg => arg !== '--smoke-test' && arg !== previewArgument))) {
    printerr('Usage: linux-wow-launcher [--launch battlenet|archon|wow|forever]');
    imports.system.exit(2);
}
const app = new Gtk.Application({
    application_id: APP_ID,
    flags: preview || smokeTest ? Gio.ApplicationFlags.NON_UNIQUE : Gio.ApplicationFlags.FLAGS_NONE,
});
let launcher;
let window;
let status;
let busy = false;
const controls = [];
const launchControls = [];
const maintenanceActions = [];
const running = new Set();
let drivers;
let checkingUpdates = false;
let checkUpdatesAction;
let protonCheck;
let umuCheck;
let driverCheck;
let protonUpdateButton;
let umuUpdateButton;
let driverUpdateButton;
let protonNotice;
let umuNotice;
let driverNotice;
let protonDetails = 'Proton-CachyOS has not been checked yet.';
let umuDetails = 'UMU has not been checked yet.';
let driverDetails = 'NVIDIA drivers have not been checked yet.';
const notified = new Map();
let updateSchedule;

function report(message) {
    print(message);
    if (status)
        status.set_label(message);
}

function confirm(title, detail, acceptLabel = 'Continue') {
    Gtk.init();
    const dialog = new Gtk.MessageDialog({
        transient_for: window ?? null, modal: true,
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

function confirmPackages(packageName) {
    return confirm(`Install missing system dependency: ${packageName}?`,
        'Only this missing package and its dependencies will be installed using your distro package manager. System authorization is required. Proton and Windows applications remain in your user-local directory.', 'Install');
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
    for (const [button, kind] of launchControls)
        button.set_sensitive(!preview && !busy && Boolean(launcher.executable(kind)));
    for (const control of controls)
        control.set_sensitive(!preview && !busy);
    for (const [action, kind] of maintenanceActions)
        action.set_enabled(!preview && !busy && !running.size &&
            (action.get_name() !== 'uninstall' || !checkingUpdates) && (!kind || Boolean(launcher.executable(kind))));
    checkUpdatesAction?.set_enabled(!busy && !checkingUpdates);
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
    if (kind === 'proton') {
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
        text: kind === 'proton' ? 'Proton-CachyOS updates' : kind === 'umu' ? 'UMU updates' : kind === 'driver' ? 'NVIDIA driver updates' : 'Update check details',
        secondary_text: kind === 'proton' ? protonDetails : kind === 'umu' ? umuDetails : kind === 'driver' ? driverDetails : `${protonDetails}\n\n${umuDetails}\n\n${driverDetails}`,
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

async function checkUpdates() {
    if (checkingUpdates)
        return;
    checkingUpdates = true;
    protonCheck = null;
    umuCheck = null;
    driverCheck = null;
    protonDetails = 'Checking latest Proton-CachyOS release...';
    umuDetails = 'Checking UMU...';
    driverDetails = 'Checking NVIDIA graphics and distro packages...';
    setNotice(protonNotice, '', false);
    setNotice(umuNotice, '', false);
    setNotice(driverNotice, '', false);
    app.hold();
    refresh();
    try {
        if (preview) {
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
            await Promise.all([
                launcher.checkProtonUpdate().then(showProtonCheck, error => showCheckFailure('proton', error)),
                launcher.checkUmuUpdate().then(showUmuCheck, error => showCheckFailure('umu', error)),
                drivers.check().then(showDriverCheck, error => showCheckFailure('driver', error)),
            ]);
        }
        publishUpdateNotifications(app, protonCheck, driverCheck, notified, Boolean(preview), umuCheck);
    } finally {
        checkingUpdates = false;
        refresh();
        app.release();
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
        await checkUpdates();
    }
}

async function perform(operation) {
    if (preview) {
        report('Notification preview mode: installation and maintenance are disabled.');
        return;
    }
    if (busy)
        return;
    busy = true;
    app.hold();
    refresh();
    try {
        await operation();
    } catch (error) {
        console.error(error.message);
        report(`Error: ${error.message}`);
    } finally {
        busy = false;
        refresh();
        app.release();
    }
}

async function launch(kind) {
    const {argv, options} = await launcher.prepareLaunch(launcher.executable(kind));
    const process = startProcess(argv, options);
    running.add(process);
    report(`Started ${kind}. First launch may download the Steam runtime.`);
    app.hold();
    finishProcess(process).then(() => report(`${kind} closed.`), error => {
        console.error(error.message);
        report(`Error: ${error.message}`);
    }).then(() => {
        launcher.shortcuts();
        refresh();
    }).catch(error => {
        console.error(error.message);
        report(`Error: ${error.message}`);
    }).finally(() => {
        running.delete(process);
        refresh();
        app.release();
    });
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

async function chooseInstall() {
    report('Searching Steam, Faugus and UMU prefixes for WoW...');
    const candidates = await launcher.discoverWowInstalls();
    const dialog = new Gtk.Dialog({
        title: 'Existing WoW installations', transient_for: window, modal: true,
        default_width: 760, default_height: 460,
    });
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Browse...', 1001);
    dialog.add_button('Use existing files', Gtk.ResponseType.APPLY);
    dialog.add_button('Move into launcher', Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const content = dialog.get_content_area();
    content.set_spacing(12);
    content.set_margin_start(16);
    content.set_margin_end(16);
    content.set_margin_top(16);
    content.set_margin_bottom(16);
    content.append(new Gtk.Label({
        label: 'Select an install root. Moving includes all editions and shared Data. Browse if no install was detected.',
        wrap: true, xalign: 0,
    }));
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
        const selected = Boolean(list.get_selected_row());
        dialog.set_response_sensitive(Gtk.ResponseType.APPLY, selected);
        dialog.set_response_sensitive(Gtk.ResponseType.ACCEPT, selected);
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
                const row = list.get_selected_row();
                if ([Gtk.ResponseType.APPLY, Gtk.ResponseType.ACCEPT].includes(response) && row) {
                    const candidate = candidates[row.get_index()];
                    resolve({
                        candidate: launcher.describeWowInstall(candidate.root, candidate.label,
                            legacy.get_selected() === 1 ? 'forever' : 'wow'),
                        rootKind: legacy.get_selected() === 1 ? 'forever' : 'wow',
                        move: response === Gtk.ResponseType.ACCEPT,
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
    if (!choice.move) {
        launcher.setClients(choice.candidate.clients);
        report('Existing WoW files selected. Shortcuts and Archon discovery paths updated.');
        return;
    }
    const plan = await launcher.planWowMove(choice.candidate.root, choice.rootKind);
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

function utilitiesMenu() {
    const menu = new Gio.Menu();
    const add = (section, name, label, operation, kind) => {
        const action = new Gio.SimpleAction({name});
        action.connect('activate', () => perform(operation));
        app.add_action(action);
        maintenanceActions.push([action, kind]);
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
    menu.append_section('Battle.net', battleNet);
    const games = new Gio.Menu();
    add(games, 'locate-wow', 'Find, locate or move WoW installs...', locateOrMove);
    for (const [kind, label] of [['wow', 'WoW'], ['forever', 'WoW Forever']]) {
        add(games, `backup-${kind}`, `Back up ${label} settings`, async () => {
            await launcher.backupWowSettings(kind);
        }, kind);
        add(games, `restore-${kind}`, `Restore ${label} settings...`, () => restoreSettings(kind), kind);
        add(games, `delete-${kind}`, `Delete ${label} game files...`, async () => {
            const root = await launcher.wowInstallRoot(kind);
            if (await confirmMaintenance('Permanently delete this WoW install?',
                `Folder: ${root}\n\nALL contents of this folder will be deleted, including shared Data, every edition, settings and addons. Back up settings first if needed. Stored settings backups outside this folder are kept. Use Battle.net to install the game again.`, 'Delete files'))
                await launcher.deleteWowFiles(kind, root);
        }, kind);
    }
    menu.append_section('World of Warcraft', games);
    const shortcuts = new Gio.Menu();
    add(shortcuts, 'recreate-shortcuts', 'Recreate desktop icons', () => launcher.recreateShortcuts());
    menu.append_section('Shortcuts', shortcuts);
    const application = new Gio.Menu();
    add(application, 'uninstall', 'Uninstall Linux WoW Launcher...', uninstall);
    menu.append_section('Application', application);
    const updates = new Gio.Menu();
    checkUpdatesAction = new Gio.SimpleAction({name: 'check-updates'});
    checkUpdatesAction.connect('activate', () => {
        if (checkingUpdates)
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
    updates.append('Check Proton, UMU and NVIDIA updates', 'app.check-updates');
    for (const [name, kind, label] of [
        ['show-update-details', 'all', 'View update details'],
        ['show-proton-updates', 'proton', null], ['show-umu-updates', 'umu', null], ['show-driver-updates', 'driver', null],
    ]) {
        const action = new Gio.SimpleAction({name});
        action.connect('activate', () => showUpdateDetails(kind));
        app.add_action(action);
        if (label)
            updates.append(label, `app.${name}`);
    }
    menu.append_section('Updates', updates);
    return new Gtk.MenuButton({icon_name: 'view-more-symbolic', tooltip_text: 'Utilities and maintenance', menu_model: menu});
}

function button(label, operation, kind) {
    const widget = new Gtk.Button({label});
    widget.connect('clicked', () => perform(operation));
    if (kind)
        launchControls.push([widget, kind]);
    else
        controls.push(widget);
    return widget;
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

app.connect('activate', () => {
    if (window) {
        window.present();
        return;
    }
    launcher = new Launcher(report, confirmPackages);
    updateSchedule = new UpdateSchedule();
    drivers = new DriverUpdates(launcher);
    window = new Gtk.ApplicationWindow({
        application: app, title: 'Linux WoW Launcher', default_width: 620, default_height: 460,
    });
    window.set_icon_name(APP_ID);
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: 16,
        margin_top: 24, margin_bottom: 24, margin_start: 24, margin_end: 24,
    });
    const title = new Gtk.Label({label: 'Linux WoW Launcher', xalign: 0});
    title.add_css_class('title-1');
    const heading = new Gtk.Box({spacing: 12});
    title.set_hexpand(true);
    heading.append(title);
    const utilities = utilitiesMenu();
    heading.append(utilities);
    box.append(heading);
    box.append(new Gtk.Label({
        label: 'User-local Proton-CachyOS | No Steam required', xalign: 0,
    }));
    const rows = [
        ['Battle.net', 'Install Battle.net', () => launcher.installBattleNet(), 'battlenet'],
        ['Archon (Windows)', 'Install / update Archon', () => launcher.installArchon(), 'archon'],
        ['World of Warcraft', 'Select WoW .exe', () => chooseClient('wow'), 'wow'],
        ['World of Warcraft Forever', 'Select Forever .exe', () => chooseClient('forever'), 'forever'],
    ];
    for (const [name, installLabel, install, kind] of rows) {
        const row = new Gtk.Box({spacing: 10});
        row.append(new Gtk.Label({label: name, xalign: 0, hexpand: true}));
        row.append(button(installLabel, install));
        row.append(button('Launch', () => launch(kind), kind));
        box.append(row);
    }
    protonNotice = updateNotice(updateProton, 'proton');
    umuNotice = updateNotice(updateUmu, 'umu');
    driverNotice = updateNotice(updateDriver, 'driver');
    protonUpdateButton = protonNotice.action;
    umuUpdateButton = umuNotice.action;
    driverUpdateButton = driverNotice.action;
    box.append(protonNotice.bar);
    box.append(umuNotice.bar);
    box.append(driverNotice.bar);
    status = new Gtk.Label({
        label: preview ? 'Notification preview only. No downloads or system changes. Recheck from Utilities to repeat the toasts.' :
            'Ready. Install Battle.net to get started. Downloads happen only when requested.',
        xalign: 0, wrap: true, selectable: true, vexpand: true, valign: Gtk.Align.END,
    });
    box.append(status);
    window.set_child(box);
    window.connect('close-request', () => {
        if (busy) {
            report('Wait for setup to finish before closing the window.');
            return true;
        }
        return false;
    });
    refresh();
    window.present();
    if (preview)
        checkUpdates().catch(error => report(`Notification preview failed: ${error.message}`));
    if (smokeTest) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (!window.get_visible())
                throw new Error('GTK window did not open.');
            for (const name of ['reset-battlenet', 'reinstall-battlenet', 'locate-wow', 'backup-wow', 'restore-wow', 'delete-wow', 'recreate-shortcuts', 'uninstall', 'check-updates']) {
                if (!app.lookup_action(name))
                    throw new Error(`Utility action is missing: ${name}`);
            }
            utilities.popup();
            if (!utilities.get_popover()?.get_visible())
                throw new Error('Utilities menu did not open.');
            if (!preview) {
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
                if (protonNotice.bar.get_visible() !== Boolean(preview.protonError || preview.proton.updateAvailable))
                    throw new Error('Unexpected Proton preview notice visibility.');
                if (umuNotice.bar.get_visible() !== Boolean(preview.umuError || preview.umu.updateAvailable))
                    throw new Error('Unexpected UMU preview notice visibility.');
                if (driverUpdateButton.get_sensitive() || protonUpdateButton.get_sensitive() || umuUpdateButton.get_sensitive())
                    throw new Error('Preview update actions must be disabled.');
                if (!preview.driver?.plan && driverUpdateButton.get_visible())
                    throw new Error('Advisory-only previews must not show a driver update action.');
                if (app.lookup_action('uninstall').get_enabled())
                    throw new Error('Preview mode must disable uninstall.');
            }
            print('GTK window, utility menu and update notices verified.');
            app.quit();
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
        await backend.execute(backend.executable(args[1]));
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
