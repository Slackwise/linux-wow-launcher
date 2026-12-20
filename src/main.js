import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Pango from 'gi://Pango';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {APP_ID, ROOT, Launcher, isWowKind, isWowTestClient, launcherIconName, wowEditionLabel, wowEditionGroup, startProcess, finishProcess} from './core.js';
import {DriverUpdates} from './drivers.js';
import {notificationPreview, publishUpdateNotifications} from './notifications.js';
import {runUpdateChecks, UpdateSchedule} from './update-schedule.js';
import {Tray} from './tray.js';
import {readVersion} from './self-update.js';
import {appendLauncherLog, exportDiagnostics, launchLogFile} from './diagnostics.js';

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
let Adw;
if (args[0] !== '--launch') {
    try {
        imports.gi.versions.Adw = '1';
        Adw = imports.gi.Adw;
        if (!Adw.NavigationSplitView || !Adw.Breakpoint)
            throw new Error('libadwaita 1.4 or newer is required.');
    } catch (error) {
        const detail = 'Install libadwaita 1.4 or newer, or rerun the Linux WoW Launcher installer to install missing dependencies.';
        printerr(`${detail}\n${error.message}`);
        Gtk.init();
        const loop = new GLib.MainLoop(null, false);
        const dialog = new Gtk.MessageDialog({modal: true, message_type: Gtk.MessageType.ERROR,
            buttons: Gtk.ButtonsType.CLOSE, text: 'Missing launcher dependency', secondary_text: detail});
        dialog.connect('response', () => { dialog.destroy(); loop.quit(); });
        dialog.present();
        loop.run();
        imports.system.exit(1);
    }
}
const app = new (Adw ? Adw.Application : Gtk.Application)({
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
const buttonContents = new WeakMap();
const applicationImages = [];
const launchControls = [];
const maintenanceActions = [];
const itemActions = [];
const detailActions = [];
const interactiveAreas = [];
const running = new Set();
let runningGames = new Map();
let gameDetectionError = '';
let runningBattleNet = [];
let battleNetDetectionError = '';
const runningCompanions = new Map();
const companionDetectionErrors = new Map();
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
const updateStatusLabels = {};
const updateIndicators = {};
const pendingUpdates = {launcher: false, proton: false, umu: false, driver: false};
let updatesBadge;
let updatesSidebarRow;
let protonDetails = 'Proton-CachyOS has not been checked yet.';
let launcherDetails = 'Linux WoW Launcher has not been checked yet.';
let umuDetails = 'UMU has not been checked yet.';
let driverDetails = 'NVIDIA drivers have not been checked yet.';
const notified = new Map();
let updateSchedule;
const variantGroups = [];
let testClientsSwitch;
let restoringTestClients = false;
let restoringCompanions = false;
let restoringCurseforgeMode = false;
let restoringTray = false;
let tray;
let trayHeld = false;
let curseforgeDropdown;
let curseforgeLaunchButton;
let archonButton;
let curseforgeModes = [];
let battleNetButton;
let resetBattleNetButton;
let repairNvidiaButton;
let quitConfirmation = false;
let quitting = false;

function report(message) {
    print(message);
    if (!preview && !smokeTest) {
        try {
            appendLauncherLog(message);
        } catch (error) {
            printerr(`Could not save launcher log: ${error.message}`);
        }
    }
    if (status) {
        status.set_label(message);
        statusRevision++;
    }
}

function reportBackground(message) {
    if (busy || checkingUpdates) {
        print(message);
        if (!preview && !smokeTest) {
            try {
                appendLauncherLog(message);
            } catch (error) {
                printerr(`Could not save launcher log: ${error.message}`);
            }
        }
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
    if (parent && !parent.get_visible())
        parent.present();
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

function confirmPlan(title, detail, acceptLabel) {
    if (window && !window.get_visible())
        window.present();
    const dialog = new Gtk.Dialog({title, transient_for: window, modal: true, default_width: 700, default_height: 520});
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button(acceptLabel, Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    const text = new Gtk.TextView({editable: false, cursor_visible: false, wrap_mode: Gtk.WrapMode.WORD_CHAR});
    text.get_buffer().set_text(detail, -1);
    const scroll = new Gtk.ScrolledWindow({vexpand: true, hexpand: true, child: text});
    dialog.get_content_area().append(scroll);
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
    if (running.size || runningGames.size || runningBattleNet.length)
        throw new Error('Close launched Windows applications before maintenance.');
    const accepted = await confirm(title, `${detail}\n\nClose Battle.net, WoW, Archon and any other launcher using these files before continuing.`, label);
    if (!accepted)
        report('Cancelled. No files were changed.');
    return accepted;
}

function notifyWhenHidden(title, message) {
    if (!window || window.get_visible())
        return;
    const notification = new Gio.Notification();
    notification.set_title(title);
    notification.set_body(message);
    app.send_notification('tray-status', notification);
}

function requestQuit() {
    if (!busy) {
        quitting = true;
        app.quit();
        return;
    }
    if (quitConfirmation)
        return;
    quitConfirmation = true;
    confirm('Quit during an operation?',
        'The current operation may be interrupted or left incomplete. Running Windows applications are not intentionally stopped.', 'Quit')
        .then(accepted => {
            quitConfirmation = false;
            if (accepted) {
                quitting = true;
                app.quit();
            }
        });
}

function trayAvailability(available) {
    if (available && !trayHeld) {
        app.hold();
        trayHeld = true;
        report('Tray icon available. Closing the window keeps the launcher running.');
    } else if (!available) {
        if (!quitting && window && !window.get_visible())
            window.present();
        if (trayHeld) {
            trayHeld = false;
            app.release();
        }
        if (!quitting && launcher.settings.trayEnabled)
            report('No tray host is available. The window will remain open; enable a StatusNotifier/AppIndicator extension.');
    }
}

function enableTray() {
    if (tray)
        return;
    const instance = new Tray(launcherIconName(), () => window.present(), trayAvailability, error => {
        console.error(error);
        report(error);
        notifyWhenHidden('Linux WoW Launcher tray', error);
    });
    tray = instance;
    try {
        updateTrayMenu();
        instance.start();
    } catch (error) {
        tray = null;
        instance.stop();
        throw error;
    }
}

function disableTray() {
    if (tray) {
        const instance = tray;
        tray = null;
        instance.stop();
    }
}

function updateTrayMenu() {
    if (!tray)
        return;
    const allowed = !preview && !busy && !checkingUpdates;
    const gameKinds = new Map([['wow', wowEditionLabel('wow')], ['forever', wowEditionLabel('forever')]]);
    for (const variant of launcher.wowVariants()) {
        if (launcher.settings.showTestClients === true || !isWowTestClient(variant.kind, variant.executable))
            gameKinds.set(variant.kind, variant.label);
    }
    const companionKinds = [['archon', 'Archon', Boolean(launcher.archonExe())],
        ...launcher.curseforge.modes().map(mode =>
            [`curseforge-${mode.id}`, `CurseForge (${mode.label})`, Boolean(launcher.curseforge.executable(mode.id))])];
    const launchItems = [{
        key: 'battlenet', label: 'Battle.net', enabled: allowed && Boolean(launcher.battleNetExe()),
        action: () => perform(openBattleNet, 'Launch Battle.net'),
    }];
    const stopItems = [{
        key: 'battlenet', label: 'Battle.net', enabled: allowed && Boolean(launcher.battleNetExe()),
        action: () => perform(stopBattleNetAction, 'Force stop Battle.net'),
    }];
    for (const [kind, label] of gameKinds) {
        launchItems.push({key: kind, label, enabled: allowed && !gameDetectionError,
            action: () => perform(() => launch(kind), `Launch ${label}`)});
        stopItems.push({key: kind, label, enabled: allowed && !gameDetectionError && Boolean(launcher.clientExe(kind)),
            action: () => perform(() => stopGameAction(kind), `Force stop ${label}`)});
    }
    for (const [kind, label, installed] of companionKinds) {
        launchItems.push({key: kind, label, enabled: allowed && installed,
            action: () => perform(() => launch(kind), `Launch ${label}`)});
        stopItems.push({key: kind, label, enabled: allowed && installed,
            action: () => perform(() => stopCompanionAction(kind, label), `Force stop ${label}`)});
    }
    tray.setMenu([
        {key: 'open', label: 'Open Linux WoW Launcher', action: () => window.present()},
        {key: 'launch', label: 'Launch', children: launchItems},
        {key: 'stop', label: 'Force Stop...', children: stopItems},
        {key: 'updates', label: 'Check for updates', enabled: allowed,
            action: () => app.lookup_action('check-updates').activate(null)},
        {key: 'quit', label: 'Quit Linux WoW Launcher', action: requestQuit},
    ]);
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
            let entries = variants.filter(variant => {
                const test = isWowTestClient(variant.kind, variant.executable);
                return group.id === 'test' ? test : !test && wowEditionGroup(variant.kind) === group.id;
            });
            if (group.id === 'classic' && !entries.length)
                entries = [{kind: 'wow-classic', label: 'WoW Classic (not located)'}];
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
                testClientsSwitch.get_active() : entries.length > 0));
        }
    }
    for (const [button, kind] of launchControls) {
        if (isWowKind(kind)) {
            updateGameButton(button, kind);
            button.set_sensitive(!preview && !processing && !gameDetectionError);
        } else {
            button.set_sensitive(!preview && !processing && Boolean(launcher.executable(kind)));
        }
    }
    for (const control of controls)
        control.set_sensitive(!preview && !processing);
    const battleNetInstalled = Boolean(launcher.battleNetExe());
    if (battleNetButton) {
        setButtonLabel(battleNetButton, runningBattleNet.length ? 'Force Stop' : battleNetInstalled ? 'Launch' : 'Install');
        battleNetButton.set_sensitive(!preview && !processing && !battleNetDetectionError);
        if (runningBattleNet.length)
            battleNetButton.add_css_class('destructive-action');
        else
            battleNetButton.remove_css_class('destructive-action');
    }
    const maintenanceAllowed = !preview && !processing && !running.size && !runningGames.size && !runningBattleNet.length;
    resetBattleNetButton?.set_sensitive(maintenanceAllowed && battleNetInstalled);
    repairNvidiaButton?.set_sensitive(maintenanceAllowed);
    for (const group of variantGroups) {
        updateGameButton(group.button, group.kinds[group.dropdown.get_selected()]);
        group.button.set_sensitive(!preview && !processing && !gameDetectionError && group.kinds.length > 0);
    }
    const selectedCurseforge = curseforgeModes[curseforgeDropdown?.get_selected()]?.id;
    for (const [widget, kind] of [[archonButton, 'archon'],
        [curseforgeLaunchButton, selectedCurseforge ? `curseforge-${selectedCurseforge}` : null]]) {
        if (!widget)
            continue;
        const active = Boolean(runningCompanions.get(kind)?.length);
        const installed = Boolean(kind && launcher.executable(kind));
        setButtonLabel(widget, active ? 'Force Stop' : installed ? 'Launch' : 'Install');
        widget.set_sensitive(!preview && !processing && Boolean(kind) && !companionDetectionErrors.has(kind));
        if (active)
            widget.add_css_class('destructive-action');
        else
            widget.remove_css_class('destructive-action');
    }
    for (const [action, kind] of maintenanceActions)
        action.set_enabled(!preview && !processing && !running.size && !runningGames.size &&
            !runningBattleNet.length && (!kind || Boolean(launcher.executable(kind))));
    for (const action of itemActions)
        action.set_enabled(!preview && !processing);
    app.lookup_action('launch-battlenet')?.set_enabled(
        !preview && !processing && !battleNetDetectionError && !runningBattleNet.length && battleNetInstalled);
    for (const [name, kind] of [['archon', 'archon'],
        ['curseforge', selectedCurseforge ? `curseforge-${selectedCurseforge}` : null]]) {
        const installed = Boolean(kind && launcher.executable(kind));
        const available = !preview && !processing && Boolean(kind) && !companionDetectionErrors.has(kind);
        const stopped = available && !runningCompanions.get(kind)?.length;
        app.lookup_action(`install-${name}`)?.set_enabled(stopped);
        app.lookup_action(`launch-${name}`)?.set_enabled(stopped && installed);
        app.lookup_action(`reinstall-${name}`)?.set_enabled(stopped && installed);
        app.lookup_action(`uninstall-${name}`)?.set_enabled(stopped && installed);
    }
    checkUpdatesAction?.set_enabled(!busy && !checkingUpdates);
    launcherUpdateButton?.set_sensitive(!preview && !busy && !checkingUpdates && Boolean(launcherCheck?.updateAvailable));
    protonUpdateButton?.set_sensitive(!preview && !busy && !running.size && !runningGames.size &&
        !runningBattleNet.length && !checkingUpdates && Boolean(protonCheck?.updateAvailable));
    umuUpdateButton?.set_sensitive(!preview && !busy && !running.size && !runningGames.size &&
        !runningBattleNet.length && !checkingUpdates && Boolean(umuCheck?.updateAvailable));
    driverUpdateButton?.set_sensitive(!preview && !busy && !running.size && !runningGames.size &&
        !runningBattleNet.length && !checkingUpdates && Boolean(driverCheck?.plan));
    updateApplicationImages();
    updateTrayMenu();
}

function updateApplicationImages() {
    for (const entry of applicationImages) {
        try {
            const kind = typeof entry.kind === 'function' ? entry.kind() : entry.kind;
            const filename = launcher.applicationIcon(kind);
            if (filename === entry.source && !entry.error)
                continue;
            if (filename) {
                const file = Gio.File.new_for_path(filename);
                Gdk.Texture.new_from_file(file);
                entry.image.set_from_gicon(new Gio.FileIcon({file}));
            } else {
                entry.image.set_from_icon_name(entry.fallback);
            }
            entry.source = filename;
            entry.error = '';
        } catch (error) {
            if (entry.error !== error.message) {
                console.error(error.message);
                reportBackground(`Could not load an application icon: ${error.message}`);
            }
            entry.error = error.message;
            entry.source = null;
            entry.image.set_from_icon_name(entry.fallback);
        }
    }
}

function updateGameButton(button, kind) {
    const active = (runningGames.get(kind)?.length ?? 0) > 0;
    setButtonLabel(button, active ? 'Force Stop' : 'Launch');
    if (active)
        button.add_css_class('destructive-action');
    else
        button.remove_css_class('destructive-action');
}

function checkRunningGames() {
    try {
        runningGames = launcher.runningGames();
        gameDetectionError = '';
    } catch (error) {
        if (gameDetectionError !== error.message) {
            console.error(error.message);
            reportBackground(`Could not detect running games: ${error.message}`);
        }
        gameDetectionError = error.message;
    }
    try {
        runningBattleNet = launcher.runningBattleNet();
        battleNetDetectionError = '';
    } catch (error) {
        if (battleNetDetectionError !== error.message) {
            console.error(error.message);
            reportBackground(`Could not detect Battle.net processes: ${error.message}`);
        }
        battleNetDetectionError = error.message;
    }
    const mode = curseforgeModes[curseforgeDropdown?.get_selected()]?.id;
    for (const kind of ['archon', ...(mode ? [`curseforge-${mode}`] : [])]) {
        try {
            runningCompanions.set(kind, launcher.runningCompanion(kind));
            companionDetectionErrors.delete(kind);
        } catch (error) {
            if (companionDetectionErrors.get(kind) !== error.message) {
                console.error(error.message);
                reportBackground(`Could not detect ${kind} processes: ${error.message}`);
            }
            companionDetectionErrors.set(kind, error.message);
        }
    }
    refresh();
}

function setUpdateIndicator(kind, text) {
    const indicator = updateIndicators[kind];
    indicator.set_label(text);
    indicator.set_visible(Boolean(text));
}

function updatePending(kind, available) {
    pendingUpdates[kind] = Boolean(available);
    if (!updatesBadge)
        return;
    const count = Object.values(pendingUpdates).filter(Boolean).length;
    updatesBadge.set_label(String(count));
    updatesBadge.set_visible(count > 0);
    updatesSidebarRow.update_property([Gtk.AccessibleProperty.LABEL],
        [count ? `Updates, ${count} pending` : 'Updates']);
    if (count)
        updatesSidebarRow.add_css_class('updates-pending');
    else
        updatesSidebarRow.remove_css_class('updates-pending');
}

function showProtonCheck(check) {
    protonCheck = check;
    updatePending('proton', check.updateAvailable);
    protonDetails = `Installed: ${check.installedVersion ?? 'none'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local install/update is available.' : 'Proton-CachyOS is up to date.'}`;
    updateStatusLabels.proton.set_label(check.updateAvailable ?
        `${check.installedVersion ? 'Update' : 'Install'} available: ${check.latestVersion}` : `Up to date: ${check.latestVersion}`);
    setUpdateIndicator('proton', check.updateAvailable ? (check.installedVersion ? 'Update available' : 'Install available') : '');
    setButtonLabel(protonUpdateButton, check.installedVersion ? 'Update' : 'Install');
    protonUpdateButton.set_visible(check.updateAvailable);
}

function showLauncherCheck(check) {
    launcherCheck = check;
    updatePending('launcher', check.updateAvailable);
    launcherDetails = `Installed: ${check.installedVersion ?? 'unknown (source or older installation)'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local update is available. Restart after installing.' : 'Linux WoW Launcher is up to date.'}`;
    updateStatusLabels.launcher.set_label(check.updateAvailable ? `Update available: ${check.latestVersion}` : `Up to date: ${check.latestVersion}`);
    setUpdateIndicator('launcher', check.updateAvailable ? 'Update available' : '');
    launcherUpdateButton.set_visible(check.updateAvailable);
}

function showUmuCheck(check) {
    umuCheck = check;
    updatePending('umu', check.updateAvailable);
    umuDetails = check.message ?? `Installed: ${check.installedVersion ?? 'unknown'}\nLatest: ${check.latestVersion}\n${check.updateAvailable ? 'A user-local update is available.' : 'Portable UMU is up to date.'}`;
    updateStatusLabels.umu.set_label(check.message ?? (check.updateAvailable ? `Update available: ${check.latestVersion}` : `Up to date: ${check.latestVersion}`));
    setUpdateIndicator('umu', check.updateAvailable ? 'Update available' : '');
    umuUpdateButton.set_visible(check.updateAvailable);
}

function showDriverCheck(check) {
    driverCheck = check;
    driverDetails = check.message;
    const updates = Boolean(check.updates?.length);
    const missing = Boolean(check.hardware && (!check.runningVersion || check.advisory));
    const install = check.plan?.onlyUpgrade === false;
    updatePending('driver', updates || install);
    const summary = updates ? check.plan ? 'NVIDIA driver updates are available.' : 'NVIDIA updates are available. Update using your distro tools.' :
        'NVIDIA driver setup needs attention.';
    updateStatusLabels.driver.set_label(updates || missing || install ? summary : check.message);
    setUpdateIndicator('driver', updates ? 'Update available' : install ? 'Install available' : missing ? 'Needs attention' : '');
    setButtonLabel(driverUpdateButton, install ? 'Install' : 'Update');
    driverUpdateButton.set_visible(Boolean(check.plan) && (updates || install || missing));
}

function showCheckFailure(kind, error) {
    const message = error.message ?? String(error);
    console.error(message);
    updateStatusLabels[kind].set_label('Check failed. View details.');
    setUpdateIndicator(kind, 'Check failed');
    if (kind === 'launcher') {
        launcherDetails = `Launcher update check failed: ${message}`;
        launcherUpdateButton.set_visible(false);
    } else if (kind === 'proton') {
        protonDetails = `Proton update check failed: ${message}`;
        protonUpdateButton.set_visible(false);
    } else if (kind === 'umu') {
        umuDetails = `UMU update check failed: ${message}`;
        umuUpdateButton.set_visible(false);
    } else {
        driverDetails = `NVIDIA update check failed: ${message}`;
        driverUpdateButton.set_visible(false);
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
    for (const label of Object.values(updateStatusLabels))
        label.set_label('Checking...');
    for (const kind of Object.keys(updateIndicators))
        setUpdateIndicator(kind, '');
    for (const action of [launcherUpdateButton, protonUpdateButton, umuUpdateButton, driverUpdateButton])
        action.set_visible(false);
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
                'Update checks complete.' : 'Some update checks failed. See Updates for details.');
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

async function resetBattleNetAction() {
    if (await confirmMaintenance('Reset Battle.net?',
        'Permanently wipe Battle.net login state, settings, caches, Agent state and Battle.net-specific registry keys in the managed prefix. Keep launcher binaries, WoW files and WoW settings.', 'Reset'))
        await launcher.resetBattleNet();
}

async function repairNvidia() {
    checkRunningGames();
    if (running.size || runningGames.size || runningBattleNet.length)
        throw new Error('Close launched Windows applications before repairing NVIDIA drivers.');
    report('Checking Ubuntu NVIDIA hardware and package repair plan...');
    const plan = await drivers.planRepair();
    const detail = `Ubuntu recommends ${plan.recommended}. APT proposes:\n\n${plan.operations.join('\n')}` +
        `\n\n${plan.secureBoot}\n\nPackage removals or driver branch changes shown above may affect your desktop. ` +
        'APT package scripts will run with administrator authorization. Save your work and restart afterward; Secure Boot may require key enrollment. No automatic reboot or autoremove will run.';
    if (await confirmPlan('Repair NVIDIA drivers?', detail, 'Repair')) {
        checkRunningGames();
        if (running.size || runningGames.size || runningBattleNet.length)
            throw new Error('Close launched Windows applications before repairing NVIDIA drivers.');
        await drivers.repair(plan);
    } else {
        report('NVIDIA driver repair cancelled. No packages were changed.');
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
        notifyWhenHidden('Linux WoW Launcher', error.message);
    } finally {
        if (statusRevision === startingRevision)
            report('Ready.');
        busy = false;
        refresh();
        app.release();
    }
}

function spawnManaged(label, {argv, options}, notifyOnExit = true) {
    options = {...options, logFile: options?.logFile ?? launchLogFile()};
    if (!window) {
        const process = startProcess(argv, {...options, inheritOutput: true});
        return new Promise((resolve, reject) => {
            process.wait_check_async(null, (source, result) => {
                try {
                    source.wait_check_finish(result);
                    resolve();
                } catch (error) {
                    reject(new Error(`${label}: ${error.message}`));
                }
            });
        });
    }
    const process = startProcess(argv, options);
    running.add(process);
    app.hold();
    finishProcess(process).then(() => {
        if (notifyOnExit)
            reportBackground(`${label} process closed.`);
    }, error => {
        console.error(error.message);
        reportBackground(`${label}: ${error.message}`);
        notifyWhenHidden(`${label} failed`, error.message);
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

function notifyHeadless(message) {
    console.error(message);
    const notification = new Gio.Notification();
    notification.set_title('Linux WoW Launcher');
    notification.set_body(message);
    app.register(null);
    app.send_notification('launch-warning', notification);
}

async function launchGame(kind, direct = false) {
    if (gameIsRunning(kind) || !await ensureGameForLaunch(kind) || gameIsRunning(kind))
        return;
    if (!direct && !launcher.battleNetExe()) {
        if (!await confirm('Install Battle.net first?',
            'Battle.net is required to launch this game. Its Windows installer, Proton and UMU will be downloaded if missing. Missing system libraries require separate confirmation and authorization.', 'Install Battle.net')) {
            report('Launch cancelled. Battle.net installation was not authorized.');
            return;
        }
        await launcher.installBattleNet();
    }
    const prepared = direct ? await launcher.prepareKind(kind) : await launcher.prepareBattleNetGame(kind);
    if (gameIsRunning(kind))
        return;
    const warnings = [];
    if (launcher.settings.launchCompanions === true) {
        for (const name of ['Archon', 'CurseForge']) {
            try {
                const companion = name === 'Archon' ? 'archon' : `curseforge-${launcher.companionCurseforgeMode()}`;
                if (launcher.runningCompanion(companion).length)
                    continue;
                const completion = spawnManaged(name, await launcher.prepareKind(companion));
                completion?.catch(error => notifyHeadless(`${name} could not start: ${error.message}`));
            } catch (error) {
                const message = `${name} could not start: ${error.message}`;
                console.error(message);
                warnings.push(message);
            }
        }
    }
    const completion = spawnManaged(direct ? wowEditionLabel(kind) : 'Battle.net', prepared, direct);
    const message = direct ? `Started ${wowEditionLabel(kind)} directly.` :
        prepared.manual ? `In Battle.net, select ${wowEditionLabel(kind)} and press Play.` :
            `Requested ${wowEditionLabel(kind)} from Battle.net. Sign in or press Play there if it does not start.`;
    report([message, ...warnings].join('\n'));
    if (!window && (warnings.length || prepared.manual))
        notifyHeadless([prepared.manual ? message : '', ...warnings].filter(Boolean).join('\n'));
    else if (warnings.length || prepared.manual)
        notifyWhenHidden('Linux WoW Launcher', [prepared.manual ? message : '', ...warnings].filter(Boolean).join('\n'));
    if (completion)
        await completion;
}

async function launch(kind, direct = false) {
    if (isWowKind(kind))
        return launchGame(kind, direct);
    spawnManaged(kind, await launcher.prepareKind(kind));
    report(`Launch requested for ${kind}.${['curseforge-native', 'curseforge-appimage'].includes(kind) ? '' : ' First launch may download the Steam runtime.'}`);
}

function gameIsRunning(kind) {
    if (!launcher.runningGames().get(kind)?.length)
        return false;
    report(`${wowEditionLabel(kind)} is already running.`);
    notifyWhenHidden('Linux WoW Launcher', `${wowEditionLabel(kind)} is already running.`);
    return true;
}

async function stopGameAction(kind) {
    const processes = launcher.runningGames().get(kind) ?? [];
    if (!processes.length) {
        const message = `${wowEditionLabel(kind)} is not running.`;
        report(message);
        notifyWhenHidden('Linux WoW Launcher', message);
        return;
    }
    if (await confirm(`Force stop ${wowEditionLabel(kind)}?`,
        'The selected game processes will be terminated immediately. Unsaved progress or settings may be lost. Battle.net and other games will not be stopped.', 'Force Stop'))
        await launcher.stopGame(kind, processes);
    else
        report('Force stop cancelled. No processes were stopped.');
    checkRunningGames();
}

async function gameAction(kind) {
    if (launcher.runningGames().get(kind)?.length)
        await stopGameAction(kind);
    else
        await launch(kind);
}

async function stopBattleNetAction() {
    const processes = launcher.runningBattleNet();
    if (!processes.length) {
        report('Battle.net is not running.');
        notifyWhenHidden('Linux WoW Launcher', 'Battle.net is not running.');
        return;
    }
    if (await confirm('Force stop Battle.net?',
        'Battle.net and its Agent processes in this launcher’s Proton prefix will be terminated immediately. Downloads or updates may be interrupted. Games will not be stopped.', 'Force Stop'))
        await launcher.stopBattleNet(processes);
    else
        report('Force stop cancelled. No processes were stopped.');
    checkRunningGames();
}

async function stopWineAction() {
    if (await confirm('Force stop all Wine/Proton apps?',
        'This terminates the shared Wine session used by this launcher, including Battle.net, WoW, Archon, and Windows CurseForge. Unsaved progress may be lost and updates may be interrupted. Unrelated Wine prefixes and native Linux apps are not stopped.', 'Force Stop'))
        await launcher.stopWine();
    else
        report('Force stop cancelled. No processes were stopped.');
    checkRunningGames();
}

function openUri(uri) {
    return new Promise((resolve, reject) => {
        Gio.AppInfo.launch_default_for_uri_async(uri, window.get_display().get_app_launch_context(), null, (_source, result) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(result);
                resolve();
            } catch (error) {
                reject(error);
            }
        });
    });
}

async function reportBug() {
    if (!await confirm('Save a diagnostic report?',
        'Save recent launcher and application logs to Downloads, then open the folder and GitHub bug-report form. Review the report for private information before attaching it manually. GitHub requires an account. Nothing is uploaded automatically.', 'Save report'))
        return;
    const {filename, downloads} = await exportDiagnostics(launcher);
    report(`Saved diagnostic report: ${filename}. Review it and attach it to the GitHub issue. Reproduce the problem first if launch logs are missing.`);
    await openUri(Gio.File.new_for_path(downloads).get_uri());
    await openUri('https://github.com/Slackwise/linux-wow-launcher/issues/new?template=bug_report.md');
}

async function stopCompanionAction(kind, label) {
    const processes = launcher.runningCompanion(kind);
    if (!processes.length) {
        report(`${label} is not running.`);
        notifyWhenHidden('Linux WoW Launcher', `${label} is not running.`);
        return;
    }
    if (await confirm(`Force stop ${label}?`,
        'The detected processes will be terminated immediately. Unsaved changes or addon updates may be lost.', 'Force Stop'))
        await launcher.stopCompanion(kind, processes);
    else
        report('Force stop cancelled. No processes were stopped.');
    checkRunningGames();
}

async function companionAction(kind, label) {
    if (launcher.runningCompanion(kind).length)
        await stopCompanionAction(kind, label);
    else if (launcher.executable(kind))
        await launch(kind);
    else if (kind === 'archon')
        await launcher.installArchon();
    else
        await installCurseForge();
}

async function openBattleNet() {
    spawnManaged('Battle.net', await launcher.prepareBattleNetGame('wow', {openOnly: true}), false);
    report('Opened Battle.net.');
}

async function battleNetAction() {
    if (launcher.runningBattleNet().length) {
        await stopBattleNetAction();
        return;
    }
    if (launcher.battleNetExe())
        await launch('battlenet');
    else
        await launcher.installBattleNet();
}

function chooseGameSetup(kind) {
    Gtk.init();
    if (window && !window.get_visible())
        window.present();
    const dialog = new Gtk.MessageDialog({
        transient_for: window ?? null, modal: true, message_type: Gtk.MessageType.QUESTION,
        text: `${wowEditionLabel(kind)} is not installed or located`,
        secondary_text: 'Find an existing installation, or open Battle.net to install the game. Downloads, copying and system package installation require confirmation.',
    });
    dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
    dialog.add_button('Find existing files', 1001);
    dialog.add_button('Install via Battle.net', 1002);
    dialog.set_default_response(Gtk.ResponseType.CANCEL);
    return new Promise(resolve => {
        dialog.connect('response', (_dialog, response) => {
            dialog.destroy();
            resolve(response === 1001 ? 'locate' : response === 1002 ? 'install' : null);
        });
        dialog.present();
    });
}

function ensureGameForLaunch(kind, openBattleNet = async () => {
    const completion = spawnManaged('Battle.net', await launcher.prepareBattleNetGame(kind, {openOnly: true}), false);
    completion?.catch(error => notifyHeadless(error.message));
}) {
    return launcher.ensureGameForLaunch(kind, {
        choose: chooseGameSetup,
        locate: locateOrMove,
        confirmBattleNet: () => confirm('Install Battle.net first?',
            'Battle.net is required to install this game. Its Windows installer, Proton and UMU will be downloaded if missing. Missing system libraries require separate confirmation and authorization.', 'Install Battle.net'),
        openBattleNet,
    });
}

async function installCurseForge(reinstall = false) {
    const mode = curseforgeModes[curseforgeDropdown.get_selected()];
    if (!mode)
        throw new Error('Select a CurseForge version.');
    const detail = mode.id === 'native' ?
        'The official Ubuntu package and its dependencies will be installed system-wide with administrator authorization. Its package scripts run as root.' :
        mode.id === 'appimage' ?
            'The official Linux AppImage will be stored in your user-local launcher directory. CurseForge officially supports Ubuntu; other distributions may not work.' :
            'The official Windows installer will run through Proton in the launcher-owned prefix. Windows compatibility is not guaranteed.';
    if (launcher.runningCompanion(`curseforge-${mode.id}`).length)
        throw new Error('Close the selected CurseForge version first.');
    if (await confirm(reinstall ? 'Reinstall CurseForge?' : 'Install CurseForge?',
        `${detail}\n\nThe vendor download is delivered over HTTPS; no independent checksum is supplied. In CurseForge, add each WoW game folder manually if it is not detected.`, reinstall ? 'Reinstall' : 'Install'))
        await launcher.curseforge.install(mode.id, reinstall);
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

async function chooseInstall(rootKind = 'wow') {
    report('Searching Steam, Faugus and UMU prefixes for WoW...');
    const candidates = await launcher.discoverWowInstalls();
    const dialog = new Gtk.Dialog({
        title: 'Existing WoW installations', transient_for: window ?? null, modal: true,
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
    legacy.set_selected(rootKind === 'forever' ? 1 : 0);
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

async function locateOrMove(kind = 'wow') {
    const choice = await chooseInstall(kind);
    if (!choice) {
        report('Cancelled. No files were changed.');
        return;
    }
    if (choice.operation === 'use') {
        launcher.setClients(choice.candidate.clients);
        report('Existing WoW files selected. The full install root is exposed to Battle.net and Archon when editions share a folder. Restart Battle.net, then use Locate Game on the complete folder containing Data and .build.info.');
        return;
    }
    const plan = await launcher.planWowMove(choice.candidate.root, choice.rootKind);
    if (choice.operation === 'copy') {
        if (await confirmMaintenance('Copy this entire WoW install?',
            `From: ${plan.source}\nTo: ${plan.destination}\n\nAll editions, shared Data, addons and settings will be copied. The source will not be moved or deleted. Symlinks in Interface and WTF are skipped; links elsewhere prevent copying. Destinations are never merged or overwritten.`, 'Copy'))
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
    add(battleNet, 'install-battlenet', 'Install Battle.net', () => launcher.installBattleNet(), null, false);
    add(battleNet, 'launch-battlenet', 'Launch Battle.net', () => launch('battlenet'), null, false);
    add(battleNet, 'reset-battlenet', 'Reset Battle.net configs and state...', resetBattleNetAction, 'battlenet');
    add(battleNet, 'reinstall-battlenet', 'Reset and reinstall Battle.net...', async () => {
        if (await confirmMaintenance('Reset and reinstall Battle.net?',
            'Download the latest installer, wipe Battle.net configs/state and remove its launcher binaries. WoW game files and settings are preserved. Complete the new Windows installer.', 'Reinstall'))
            await launcher.installBattleNet(true);
    }, 'battlenet');
    const games = {};
    for (const [kind, label] of [['wow', 'WoW'], ['forever', 'WoW Forever']]) {
        const game = new Gio.Menu();
        games[kind] = game;
        add(game, `direct-${kind}`, 'Launch directly (Proton)', () => launch(kind, true), null, false);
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
    const variants = {};
    for (const id of ['retail', 'forever', 'classic', 'other', 'test']) {
        const game = new Gio.Menu();
        variants[id] = game;
        add(game, `direct-${id}-edition`, 'Launch directly (Proton)', () => {
            const group = variantGroups.find(entry => entry.id === id);
            const kind = group?.kinds[group.dropdown.get_selected()];
            if (!kind)
                throw new Error('Select an installed edition first.');
            return launch(kind, true);
        }, null, false);
    }
    const curseforge = new Gio.Menu();
    add(curseforge, 'install-curseforge', 'Install CurseForge...', () => installCurseForge(), null, false);
    add(curseforge, 'launch-curseforge', 'Launch CurseForge', () => {
        const mode = curseforgeModes[curseforgeDropdown.get_selected()]?.id;
        if (!mode)
            throw new Error('Select a CurseForge version.');
        return launch(`curseforge-${mode}`);
    }, null, false);
    add(curseforge, 'reinstall-curseforge', 'Reinstall CurseForge...', () => installCurseForge(true), null, false);
    add(curseforge, 'uninstall-curseforge', 'Uninstall CurseForge...', async () => {
        const mode = curseforgeModes[curseforgeDropdown.get_selected()];
        if (!mode)
            throw new Error('Select a CurseForge version.');
        if (launcher.runningCompanion(`curseforge-${mode.id}`).length)
            throw new Error('Close the selected CurseForge version first.');
        const detail = mode.id === 'native' ?
            'The system package will be removed using APT and administrator authorization.' :
            mode.id === 'appimage' ? 'The managed AppImage file will be deleted.' :
                'The CurseForge Windows uninstaller will run in the managed Proton prefix.';
        if (await confirm('Uninstall CurseForge?', `${detail}\n\nGame files and addons are not intentionally removed.`, 'Uninstall'))
            await launcher.curseforge.uninstall(mode.id);
    }, null, false);
    add(curseforge, 'locate-curseforge', 'Locate Windows CurseForge...', chooseCurseForge, null, false);
    const archon = new Gio.Menu();
    add(archon, 'install-archon', 'Install Archon', () => launcher.installArchon(), null, false);
    add(archon, 'launch-archon', 'Launch Archon', () => launch('archon'), null, false);
    add(archon, 'reinstall-archon', 'Reinstall Archon...', async () => {
        if (launcher.runningCompanion('archon').length)
            throw new Error('Close Archon first.');
        if (await confirm('Reinstall Archon?', 'Download and replace the managed Archon application. Its user settings and WoW files will be kept.', 'Reinstall'))
            await launcher.installArchon(true);
    }, null, false);
    add(archon, 'uninstall-archon', 'Uninstall Archon...', async () => {
        if (launcher.runningCompanion('archon').length)
            throw new Error('Close Archon first.');
        if (await confirm('Uninstall Archon?', 'Delete the managed Archon application. Its user settings and WoW files will be kept.', 'Uninstall'))
            await launcher.uninstallArchon();
    }, null, false);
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
    return {battleNet, games, variants, curseforge, archon, application};
}

function menuButton(model, tooltip, icon = 'view-more-symbolic') {
    const widget = new Gtk.MenuButton({icon_name: icon, tooltip_text: tooltip, menu_model: model});
    widget.add_css_class('flat');
    widget.update_property([Gtk.AccessibleProperty.LABEL], [tooltip]);
    return widget;
}

function withoutMaximize(layout) {
    return layout.split(':').map(side => side.split(',').filter(button => button !== 'maximize').join(',')).join(':');
}

function preferencesGroup(title, description) {
    const group = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12});
    const heading = new Gtk.Box({spacing: 12});
    const labels = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 4, hexpand: true});
    labels.append(sectionTitle(title));
    const subtitle = new Gtk.Label({label: description, xalign: 0, wrap: true});
    subtitle.add_css_class('dim-label');
    subtitle.add_css_class('launcher-description');
    labels.append(subtitle);
    heading.append(labels);
    group.append(heading);
    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, show_separators: true});
    list.add_css_class('launcher-card');
    group.append(list);
    interactiveAreas.push(group);
    return {group, heading, list};
}

function actionRow(title, description, icon, kind) {
    const row = new Gtk.ListBoxRow({activatable: false, selectable: false, focusable: false});
    const content = new Gtk.Box({spacing: 12});
    content.add_css_class('launcher-row');
    const image = new Gtk.Image({icon_name: icon, pixel_size: 24,
        accessible_role: Gtk.AccessibleRole.PRESENTATION});
    content.append(image);
    if (kind)
        applicationImages.push({image, kind, fallback: icon, source: undefined, error: ''});
    const labels = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 4,
        hexpand: true, valign: Gtk.Align.CENTER});
    labels.append(new Gtk.Label({label: title, xalign: 0, wrap: true}));
    if (description) {
        const subtitle = new Gtk.Label({label: description, xalign: 0, wrap: true});
        subtitle.add_css_class('dim-label');
        subtitle.add_css_class('launcher-description');
        labels.append(subtitle);
    }
    content.append(labels);
    const actions = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    content.append(actions);
    row.set_child(content);
    return {row, labels, actions, image};
}

function sectionTitle(label) {
    const title = new Gtk.Label({label, xalign: 0, hexpand: true});
    title.add_css_class('heading');
    return title;
}

function button(label, operation, kind) {
    const widget = new Gtk.Button({valign: Gtk.Align.CENTER});
    const content = new Gtk.Box({spacing: 6, halign: Gtk.Align.CENTER});
    const image = new Gtk.Image({accessible_role: Gtk.AccessibleRole.PRESENTATION});
    const text = new Gtk.Label();
    content.append(image);
    content.append(text);
    widget.set_child(content);
    buttonContents.set(widget, {image, text});
    setButtonLabel(widget, label);
    widget.connect('clicked', () => perform(operation, buttonLabel(widget)));
    if (kind)
        launchControls.push([widget, kind]);
    else
        controls.push(widget);
    return widget;
}

function buttonLabel(widget) {
    return buttonContents.get(widget).text.get_label();
}

function setButtonLabel(widget, label) {
    const {image, text} = buttonContents.get(widget);
    const icon = label === 'Launch' ? 'media-playback-start-symbolic' :
        label === 'Force Stop' || label === 'Force Stop All' ? 'media-playback-stop-symbolic' :
        label === 'Reset' ? 'edit-clear-symbolic' :
        label === 'Repair' ? 'preferences-system-symbolic' :
        label === 'Update' ? 'software-update-available-symbolic' :
        label.startsWith('Install') ? 'folder-download-symbolic' : 'folder-open-symbolic';
    text.set_label(label);
    image.set_from_icon_name(icon);
    widget.update_property([Gtk.AccessibleProperty.LABEL], [label]);
}

function variantRow(id, label, menu) {
    const group = {id, kinds: []};
    const {row, labels, actions} = actionRow(label, null, 'applications-games-symbolic',
        () => group.kinds[group.dropdown.get_selected()]);
    const dropdown = Gtk.DropDown.new_from_strings(['No installed clients detected']);
    dropdown.update_property([Gtk.AccessibleProperty.LABEL], [`${label} client`]);
    labels.append(dropdown);
    group.row = row;
    group.dropdown = dropdown;
    group.button = button('Launch', () => gameAction(group.kinds[dropdown.get_selected()]));
    dropdown.connect('notify::selected', () => {
        updateGameButton(group.button, group.kinds[dropdown.get_selected()]);
        updateApplicationImages();
    });
    actions.append(group.button);
    group.menu = menuButton(menu, `${label} actions`);
    actions.append(group.menu);
    variantGroups.push(group);
    return row;
}

function chooseClient(kind) {
    const chooser = new Gtk.FileChooserNative({
        title: `Select ${wowEditionLabel(kind)} executable`,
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
    window = new Adw.ApplicationWindow({
        application: app, title: 'Linux WoW Launcher', default_width: 920, default_height: 760,
    });
    window.add_css_class('launcher-window');
    const css = new Gtk.CssProvider();
    css.load_from_data(`
        .launcher-card {
            background-color: @theme_base_color;
            border: 1px solid alpha(@theme_fg_color, 0.16);
            border-radius: 12px;
        }
        .launcher-card > row { background-color: transparent; }
        .launcher-card > row:first-child {
            border-top-left-radius: 12px; border-top-right-radius: 12px;
        }
        .launcher-card > row:last-child {
            border-bottom-left-radius: 12px; border-bottom-right-radius: 12px;
        }
        .launcher-row { padding: 12px; min-height: 48px; }
        .launcher-description { font-size: 0.9em; }
        .navigation-sidebar .updates-pending { color: #c01c28; }
        .launcher-update-count {
            background-color: #c01c28;
            color: white;
            border-radius: 999px;
            padding: 2px 8px;
            font-weight: bold;
        }
        .launcher-update-indicator {
            color: #c01c28;
            font-weight: bold;
        }
        .launcher-version {
            padding: 3px 8px;
            border-radius: 12px;
            background-color: alpha(@theme_fg_color, 0.10);
            font-size: 0.85em;
        }
        .launcher-status {
            border-top: 1px solid alpha(@theme_fg_color, 0.16);
            padding: 6px 12px;
        }
        .launcher-status progressbar trough { min-height: 4px; }
    `, -1);
    Gtk.StyleContext.add_provider_for_display(window.get_display(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    window.set_icon_name(launcherIconName());
    const menuModels = menus();
    const header = new Adw.HeaderBar();
    const contentHeader = new Adw.HeaderBar();
    const gtkSettings = Gtk.Settings.get_for_display(window.get_display());
    const updateDecorationLayout = () => {
        const layout = withoutMaximize(gtkSettings.gtk_decoration_layout);
        header.set_decoration_layout(layout);
        contentHeader.set_decoration_layout(layout);
    };
    gtkSettings.connect('notify::gtk-decoration-layout', updateDecorationLayout);
    updateDecorationLayout();
    const applicationMenu = menuButton(menuModels.application, 'Application menu', 'open-menu-symbolic');
    interactiveAreas.push(applicationMenu);
    header.pack_end(applicationMenu);
    header.set_title_widget(new Gtk.Label({label: 'Linux WoW Launcher', ellipsize: Pango.EllipsizeMode.END}));
    const pageTitle = new Gtk.Label({ellipsize: Pango.EllipsizeMode.END});
    contentHeader.set_title_widget(pageTitle);
    const stack = new Gtk.Stack({hexpand: true, vexpand: true});
    const sidebar = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
    sidebar.add_css_class('navigation-sidebar');
    sidebar.update_property([Gtk.AccessibleProperty.LABEL], ['Launcher sections']);
    const pages = {};
    const pageDefinitions = [
        ['games', 'WoW Games', 'applications-games-symbolic'],
        ['apps', 'WoW Apps', 'applications-utilities-symbolic'],
        ['updates', 'Updates', 'software-update-available-symbolic'],
        ['troubleshooting', 'Troubleshooting', 'dialog-warning-symbolic'],
        ['preferences', 'Preferences', 'emblem-system-symbolic'],
    ];
    for (const [id, title, icon] of pageDefinitions) {
        const content = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 24, vexpand: true,
            margin_top: 24, margin_bottom: 24, margin_start: 24, margin_end: 24,
        });
        const scroll = new Gtk.ScrolledWindow({hscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC, hexpand: true, vexpand: true, child: content});
        stack.add_named(scroll, id);
        pages[id] = {content, scroll};
        const row = new Gtk.ListBoxRow({activatable: true});
        const rowContent = new Gtk.Box({spacing: 12});
        rowContent.append(new Gtk.Image({icon_name: icon, pixel_size: 16}));
        rowContent.append(new Gtk.Label({label: title, xalign: 0, hexpand: true}));
        if (id === 'updates') {
            updatesSidebarRow = row;
            updatesBadge = new Gtk.Label({visible: false, valign: Gtk.Align.CENTER});
            updatesBadge.add_css_class('launcher-update-count');
            rowContent.append(updatesBadge);
        }
        row.set_child(rowContent);
        sidebar.append(row);
    }
    const pageIds = ['games', 'apps', 'updates', 'troubleshooting', 'preferences'];
    const splitView = new Adw.NavigationSplitView();
    const contentPage = new Adw.NavigationPage({title: 'WoW Games'});
    sidebar.connect('row-selected', (_list, row) => {
        if (row) {
            stack.set_visible_child_name(pageIds[row.get_index()]);
            pageTitle.set_label(pageDefinitions[row.get_index()][1]);
            contentPage.set_title(pageDefinitions[row.get_index()][1]);
            splitView.set_show_content(true);
        }
    });
    sidebar.connect('row-activated', () => splitView.set_show_content(true));
    sidebar.select_row(sidebar.get_row_at_index(preview ? 2 : 0));
    const versionFile = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('VERSION').get_path();
    const appVersion = readVersion(versionFile);
    const makeVersionBadge = () => {
        const label = new Gtk.Label({label: appVersion ?? 'Unversioned',
            halign: Gtk.Align.END, valign: Gtk.Align.START});
        label.add_css_class('launcher-version');
        label.set_tooltip_text(appVersion ? `Linux WoW Launcher ${appVersion}` : 'Launcher version is unavailable');
        return label;
    };
    const versionBadge = makeVersionBadge();
    const updatesSection = preferencesGroup('Updates', 'Status of launcher, Proton, UMU, and NVIDIA driver checks.');
    const badgeSpace = new Gtk.Box();
    const badgeSize = new Gtk.SizeGroup({mode: Gtk.SizeGroupMode.HORIZONTAL});
    badgeSize.add_widget(versionBadge);
    badgeSize.add_widget(badgeSpace);
    updatesSection.heading.append(new Gtk.Button({label: 'Check for updates', action_name: 'app.check-updates', valign: Gtk.Align.CENTER}));
    updatesSection.heading.append(badgeSpace);
    const updatesOverlay = new Gtk.Overlay({child: updatesSection.group});
    updatesOverlay.add_overlay(versionBadge);
    const updateButtons = {};
    const updateImages = {};
    const iconDirectory = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('data');
    for (const [kind, title, operation, icon] of [['launcher', 'Linux WoW Launcher', updateLauncher, `${APP_ID}.svg`],
        ['proton', 'Proton-CachyOS', updateProton, 'proton.png'], ['umu', 'UMU', updateUmu, 'umu.svg'],
        ['driver', 'NVIDIA drivers', updateDriver, 'nvidia.svg']]) {
        const row = actionRow(title, 'Not checked yet.', 'software-update-available-symbolic');
        const iconFile = iconDirectory.get_child(icon);
        Gdk.Texture.new_from_file(iconFile);
        row.image.set_from_gicon(new Gio.FileIcon({file: iconFile}));
        updateImages[kind] = {image: row.image, file: iconFile};
        updateStatusLabels[kind] = row.labels.get_last_child();
        const indicator = new Gtk.Label({visible: false, wrap: true, xalign: 1, valign: Gtk.Align.CENTER});
        indicator.add_css_class('launcher-update-indicator');
        updateIndicators[kind] = indicator;
        row.actions.append(indicator);
        const action = button('Update', operation);
        action.set_visible(false);
        updateButtons[kind] = action;
        row.actions.append(action);
        const details = new Gtk.Button({icon_name: 'dialog-information-symbolic', tooltip_text: `View ${title} update details`});
        details.update_property([Gtk.AccessibleProperty.LABEL], [`View ${title} update details`]);
        details.connect('clicked', () => showUpdateDetails(kind));
        row.actions.append(details);
        updatesSection.list.append(row.row);
    }
    launcherUpdateButton = updateButtons.launcher;
    protonUpdateButton = updateButtons.proton;
    umuUpdateButton = updateButtons.umu;
    driverUpdateButton = updateButtons.driver;
    pages.updates.content.append(updatesOverlay);
    const wineSection = preferencesGroup('Wine / Proton', 'Manage the shared Windows session used by this launcher.');
    wineSection.heading.append(makeVersionBadge());
    const wineRow = actionRow('Force stop Windows apps', 'Stop Battle.net, games, and Windows companions in this prefix.',
        'media-playback-stop-symbolic');
    const wineStopButton = button('Force Stop All', stopWineAction);
    wineStopButton.add_css_class('destructive-action');
    wineRow.actions.append(wineStopButton);
    wineSection.list.append(wineRow.row);
    pages.troubleshooting.content.append(wineSection.group);
    const battleNetSection = preferencesGroup('Battle.net', 'Install and manage Blizzard games with Proton-CachyOS.');
    battleNetSection.heading.append(makeVersionBadge());
    const {row: battleNetRow, actions: battleNetActions} = actionRow('Battle.net Launcher',
        'Sign in, install games, and manage updates.', 'applications-internet-symbolic', 'battlenet');
    battleNetButton = button('Install', battleNetAction);
    battleNetActions.append(battleNetButton);
    const battleNetMenu = menuButton(menuModels.battleNet, 'Battle.net actions');
    battleNetActions.append(battleNetMenu);
    battleNetSection.list.append(battleNetRow);
    pages.games.content.append(battleNetSection.group);
    const gameSection = preferencesGroup('World of Warcraft', 'Launch a client, or find an existing installation.');
    const gameFrame = gameSection.group;
    const gameBox = gameSection.list;
    const gameHeading = gameSection.heading;
    gameHeading.append(button('Find / locate...', locateOrMove));
    const gameMenus = {};
    const gameRows = {};
    for (const [label, kind] of [
        ['Retail', 'wow'],
        ['Forever', 'forever'],
    ]) {
        const {row, actions} = actionRow(label, kind === 'wow' ? 'The current live version of World of Warcraft.' :
            'World of Warcraft Forever client.', 'applications-games-symbolic', kind);
        gameRows[kind] = row;
        actions.append(button('Launch', () => gameAction(kind), kind));
        gameMenus[kind] = menuButton(menuModels.games[kind], `${label} actions`);
        actions.append(gameMenus[kind]);
        gameBox.append(row);
        const group = kind === 'wow' ? 'retail' : 'forever';
        gameBox.append(variantRow(group, `${label} editions`, menuModels.variants[group]));
    }
    gameBox.append(variantRow('classic', 'Classic', menuModels.variants.classic));
    gameBox.append(variantRow('other', 'Other editions', menuModels.variants.other));
    testClientsSwitch = new Gtk.Switch({active: launcher.settings.showTestClients === true, valign: Gtk.Align.CENTER});
    testClientsSwitch.update_property([Gtk.AccessibleProperty.LABEL], ['Show PTR / Beta clients']);
    testClientsSwitch.connect('notify::active', () => {
        const show = testClientsSwitch.get_active();
        if (restoringTestClients || show === (launcher.settings.showTestClients === true))
            return;
        try {
            launcher.setShowTestClients(show);
        } catch (error) {
            console.error(error.message);
            report(`Could not change test client visibility: ${error.message}`);
            restoringTestClients = true;
            testClientsSwitch.set_active(launcher.settings.showTestClients === true);
            restoringTestClients = false;
        }
        refresh();
    });
    controls.push(testClientsSwitch);
    const testClientsRow = actionRow('Test clients', 'Show installed PTR and Beta editions.', 'applications-games-symbolic');
    testClientsRow.actions.append(testClientsSwitch);
    gameBox.append(testClientsRow.row);
    gameBox.append(variantRow('test', 'PTR / Beta', menuModels.variants.test));
    pages.games.content.append(gameFrame);
    const externalSection = preferencesGroup('External Apps', 'Addons and companion tools for your WoW installation.');
    externalSection.heading.append(makeVersionBadge());
    const externalApps = externalSection.group;
    const externalBox = externalSection.list;
    const {row: curseforgeRow, labels: curseforgeLabels, actions: curseforgeActions} =
        actionRow('CurseForge', null, 'applications-utilities-symbolic', () => {
            const mode = curseforgeModes[curseforgeDropdown.get_selected()]?.id;
            return mode ? `curseforge-${mode}` : null;
        });
    curseforgeModes = launcher.curseforge.modes();
    curseforgeDropdown = Gtk.DropDown.new_from_strings(curseforgeModes.map(mode => mode.label));
    curseforgeDropdown.update_property([Gtk.AccessibleProperty.LABEL], ['CurseForge version']);
    const savedCurseforgeMode = curseforgeModes.findIndex(mode => mode.id === launcher.settings.curseforgeMode);
    if (savedCurseforgeMode >= 0)
        curseforgeDropdown.set_selected(savedCurseforgeMode);
    else if (launcher.settings.curseforgeMode) {
        report(`The saved CurseForge version is unavailable; using ${curseforgeModes[0].label}.`);
        launcher.setCurseforgeMode(curseforgeModes[0].id);
    }
    curseforgeDropdown.connect('notify::selected', () => {
        if (restoringCurseforgeMode)
            return;
        const mode = curseforgeModes[curseforgeDropdown.get_selected()];
        if (!mode || mode.id === (launcher.settings.curseforgeMode ?? curseforgeModes[0].id))
            return;
        try {
            launcher.setCurseforgeMode(mode.id);
        } catch (error) {
            console.error(error.message);
            report(`Could not save the CurseForge version: ${error.message}`);
            restoringCurseforgeMode = true;
            const previous = curseforgeModes.findIndex(mode => mode.id === launcher.settings.curseforgeMode);
            curseforgeDropdown.set_selected(previous >= 0 ? previous : 0);
            restoringCurseforgeMode = false;
        }
        checkRunningGames();
    });
    curseforgeLabels.append(curseforgeDropdown);
    curseforgeLaunchButton = button('Install', () => {
        const mode = curseforgeModes[curseforgeDropdown.get_selected()];
        if (!mode)
            throw new Error('Select a CurseForge version.');
        return companionAction(`curseforge-${mode.id}`, 'CurseForge');
    });
    curseforgeActions.append(curseforgeLaunchButton);
    const curseforgeMenu = menuButton(menuModels.curseforge, 'CurseForge actions');
    curseforgeActions.append(curseforgeMenu);
    externalBox.append(curseforgeRow);
    const {row: archonRow, actions: archonActions} = actionRow('Archon', 'Windows companion app, running through Proton.',
        'application-x-executable-symbolic', 'archon');
    archonButton = button('Install', () => companionAction('archon', 'Archon'));
    archonActions.append(archonButton);
    const archonMenu = menuButton(menuModels.archon, 'Archon actions');
    archonActions.append(archonMenu);
    externalBox.append(archonRow);
    const companions = actionRow('Start companions with games',
        'Start Archon and the selected CurseForge version before launching a game.', 'applications-utilities-symbolic');
    const companionsSwitch = new Gtk.Switch({active: launcher.settings.launchCompanions === true, valign: Gtk.Align.CENTER});
    companionsSwitch.update_property([Gtk.AccessibleProperty.LABEL], ['Start companions with games']);
    companionsSwitch.connect('notify::active', () => {
        if (restoringCompanions || companionsSwitch.get_active() === (launcher.settings.launchCompanions === true))
            return;
        try {
            launcher.setCompanionLaunch(companionsSwitch.get_active());
        } catch (error) {
            console.error(error.message);
            report(`Could not save the companion launch setting: ${error.message}`);
            restoringCompanions = true;
            companionsSwitch.set_active(launcher.settings.launchCompanions === true);
            restoringCompanions = false;
        }
    });
    controls.push(companionsSwitch);
    companions.actions.append(companionsSwitch);
    externalBox.append(companions.row);
    pages.apps.content.append(externalApps);
    const troubleshooting = preferencesGroup('Troubleshooting', 'Repair common launcher and driver problems.');
    const diagnosticsRow = actionRow('Report a bug', 'Save recent logs to Downloads and open the GitHub bug-report form.',
        'dialog-error-symbolic');
    diagnosticsRow.actions.append(button('Report bug', reportBug));
    troubleshooting.list.append(diagnosticsRow.row);
    const iconsRow = actionRow('Recreate desktop icons', 'Refresh application and game shortcuts.', 'view-refresh-symbolic');
    iconsRow.actions.append(new Gtk.Button({label: 'Recreate', action_name: 'app.recreate-shortcuts', valign: Gtk.Align.CENTER}));
    troubleshooting.list.append(iconsRow.row);
    const resetRow = actionRow('Reset Battle.net', 'Clear Battle.net state and settings without removing games.', 'edit-clear-symbolic');
    resetBattleNetButton = button('Reset', resetBattleNetAction);
    resetRow.actions.append(resetBattleNetButton);
    troubleshooting.list.append(resetRow.row);
    if (launcher.distro()?.id === 'ubuntu') {
        const nvidiaRow = actionRow('Repair NVIDIA drivers', 'Review and reinstall Ubuntu’s recommended NVIDIA driver packages.', 'video-display-symbolic');
        repairNvidiaButton = button('Repair', repairNvidia);
        nvidiaRow.actions.append(repairNvidiaButton);
        troubleshooting.list.append(nvidiaRow.row);
    }
    pages.troubleshooting.content.append(troubleshooting.group);
    const applicationSettings = preferencesGroup('Preferences', 'Optional application behavior.');
    applicationSettings.heading.append(makeVersionBadge());
    const trayRow = actionRow('Keep running in the tray',
        'Closing the window keeps the launcher running when a tray host is available.', 'preferences-system-symbolic');
    const traySwitch = new Gtk.Switch({active: launcher.settings.trayEnabled === true, valign: Gtk.Align.CENTER});
    traySwitch.update_property([Gtk.AccessibleProperty.LABEL], ['Keep running in the tray']);
    traySwitch.connect('notify::active', () => {
        const enabled = traySwitch.get_active();
        if (restoringTray || enabled === (launcher.settings.trayEnabled === true))
            return;
        try {
            if (enabled)
                enableTray();
            launcher.setTrayEnabled(enabled);
            if (!enabled)
                disableTray();
            else
                report('Waiting for a tray host. Closing the window quits until the tray icon is available.');
        } catch (error) {
            if (enabled)
                disableTray();
            console.error(error.message);
            report(`Could not change the tray setting: ${error.message}`);
            restoringTray = true;
            traySwitch.set_active(launcher.settings.trayEnabled === true);
            restoringTray = false;
        }
    });
    controls.push(traySwitch);
    trayRow.actions.append(traySwitch);
    applicationSettings.list.append(trayRow.row);
    pages.preferences.content.append(applicationSettings.group);
    pages.preferences.content.append(new Gtk.Box({vexpand: true}));
    const uninstallRow = actionRow('Uninstall Linux WoW Launcher',
        'Remove the launcher and optionally its managed data.', 'user-trash-symbolic');
    const uninstallButton = new Gtk.Button({label: 'Uninstall', action_name: 'app.uninstall', valign: Gtk.Align.CENTER});
    uninstallButton.add_css_class('destructive-action');
    uninstallRow.actions.append(uninstallButton);
    const uninstallList = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE});
    uninstallList.add_css_class('launcher-card');
    uninstallList.append(uninstallRow.row);
    interactiveAreas.push(uninstallList);
    pages.preferences.content.append(uninstallList);
    status = new Gtk.Label({
        label: preview ? 'Notification preview only. No downloads or system changes. Recheck from the application menu to repeat the toasts.' :
            'Ready. Install Battle.net to get started. Downloads happen only when requested.',
        xalign: 0, wrap: true, selectable: true,
    });
    status.set_hexpand(true);
    progress = new Gtk.ProgressBar({width_request: 120, valign: Gtk.Align.CENTER, opacity: 0, pulse_step: 0.1});
    progress.update_property([Gtk.AccessibleProperty.LABEL], ['Operation in progress; duration unknown']);
    const footer = new Gtk.Box({spacing: 12});
    footer.add_css_class('launcher-status');
    footer.append(status);
    footer.append(progress);
    const sidebarToolbar = new Adw.ToolbarView();
    sidebarToolbar.add_top_bar(header);
    sidebarToolbar.set_content(new Gtk.ScrolledWindow({hscrollbar_policy: Gtk.PolicyType.NEVER, child: sidebar}));
    const contentToolbar = new Adw.ToolbarView();
    contentToolbar.add_top_bar(contentHeader);
    const contentLayout = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    contentLayout.append(stack);
    contentLayout.append(footer);
    contentToolbar.set_content(contentLayout);
    splitView.set_sidebar(new Adw.NavigationPage({title: 'Linux WoW Launcher', child: sidebarToolbar}));
    contentPage.set_child(contentToolbar);
    splitView.set_content(contentPage);
    const breakpoint = Adw.Breakpoint.new(Adw.BreakpointCondition.parse('max-width: 550sp'));
    breakpoint.add_setter(splitView, 'collapsed', true);
    window.add_breakpoint(breakpoint);
    window.set_content(splitView);
    window.connect('close-request', () => {
        if (tray?.ready) {
            window.set_visible(false);
            return true;
        }
        if (busy) {
            requestQuit();
            return true;
        }
        quitting = true;
        app.quit();
        return false;
    });
    refresh();
    window.present();
    if (!preview && !smokeTest && launcher.settings.trayEnabled === true) {
        try {
            enableTray();
            report('Waiting for a tray host. Closing the window quits until the tray icon is available.');
        } catch (error) {
            console.error(error.message);
            report(`Could not start the tray icon: ${error.message}`);
        }
    }
    if (!preview && !smokeTest) {
        try {
            launcher.shortcuts();
            updateApplicationImages();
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
            const activePage = pages[stack.get_visible_child_name()];
            const adjustment = activePage.scroll.get_vadjustment();
            const monitor = window.get_display().get_monitor_at_surface(window.get_surface());
            const [, naturalHeight] = activePage.content.measure(Gtk.Orientation.VERTICAL, activePage.scroll.get_width());
            print(`Window sizing: width=${window.get_width()}, content=${naturalHeight}, viewport=${adjustment.get_page_size()}, total=${adjustment.get_upper()}, monitor=${monitor?.get_geometry().height ?? 0}`);
            if (!window.get_resizable() || header.get_decoration_layout() !== withoutMaximize(gtkSettings.gtk_decoration_layout) ||
                contentHeader.get_decoration_layout() !== header.get_decoration_layout() ||
                withoutMaximize('close,maximize:minimize,maximize') !== 'close:minimize')
                throw new Error('The window must remain resizable without a maximize button on either side.');
            if (window.get_content() !== splitView || splitView.get_sidebar().get_child() !== sidebarToolbar ||
                splitView.get_content() !== contentPage || contentPage.get_child() !== contentToolbar ||
                header.get_title_widget().get_label() !== 'Linux WoW Launcher')
                throw new Error('The window must use the Settings-style split view and header bars.');
            if (versionBadge.get_label() !== (appVersion ?? 'Unversioned') ||
                versionBadge.get_parent() !== updatesOverlay || pages.updates.content.get_first_child() !== updatesOverlay ||
                updatesOverlay.get_measure_overlay(versionBadge) || versionBadge.get_halign() !== Gtk.Align.END ||
                versionBadge.get_valign() !== Gtk.Align.START ||
                (stack.get_visible_child_name() === 'updates' &&
                (updatesOverlay.get_height() !== updatesSection.group.get_height() ||
                badgeSpace.get_width() < versionBadge.get_width())))
                throw new Error('The version badge must float at the top right without shifting or overlapping the content.');
            if (externalSection.heading.get_first_child().get_first_child().get_label() !== 'External Apps' ||
                externalBox.get_first_child() !== curseforgeRow || curseforgeRow.get_next_sibling() !== archonRow)
                throw new Error('External Apps must group CurseForge above Archon.');
            if (troubleshooting.heading.get_first_child().get_first_child().get_label() !== 'Troubleshooting' ||
                !resetBattleNetButton.is_ancestor(troubleshooting.list) ||
                (launcher.distro()?.id === 'ubuntu' && !repairNvidiaButton?.is_ancestor(troubleshooting.list)))
                throw new Error('Troubleshooting must include Battle.net reset and Ubuntu NVIDIA repair.');
            if (pages.troubleshooting.content.get_first_child() !== wineSection.group ||
                wineSection.group.get_next_sibling() !== troubleshooting.group ||
                pages.games.content.get_first_child() !== battleNetSection.group ||
                pages.apps.content.get_first_child() !== externalSection.group ||
                pages.preferences.content.get_first_child() !== applicationSettings.group ||
                !wineStopButton.is_ancestor(wineSection.list) || !diagnosticsRow.row.is_ancestor(troubleshooting.list))
                throw new Error('Sections must appear on their requested sidebar pages.');
            if (!iconsRow.row.is_ancestor(troubleshooting.list) ||
                pages.preferences.content.get_last_child() !== uninstallList || !uninstallRow.row.is_ancestor(uninstallList))
                throw new Error('Troubleshooting must offer icon recreation and Preferences must end with Uninstall.');
            for (const [index, id] of pageIds.entries()) {
                sidebar.select_row(sidebar.get_row_at_index(index));
                if (stack.get_visible_child_name() !== id || pageTitle.get_label() !== pageDefinitions[index][1] ||
                    contentPage.get_title() !== pageDefinitions[index][1])
                    throw new Error(`Sidebar must select the ${id} page.`);
            }
            splitView.set_collapsed(true);
            splitView.set_show_content(false);
            sidebar.emit('row-activated', sidebar.get_selected_row());
            if (!splitView.get_show_content())
                throw new Error('The selected sidebar page must reopen when the split view is collapsed.');
            splitView.set_collapsed(false);
            sidebar.select_row(sidebar.get_row_at_index(preview ? 2 : 0));
            if (Object.keys(updateStatusLabels).length !== 4 ||
                Object.entries(updateIndicators).some(([kind, indicator]) =>
                    !indicator.is_ancestor(updatesSection.list) ||
                    indicator.get_parent() !== updateButtons[kind].get_parent() ||
                    updateStatusLabels[kind].get_parent().get_parent() !== indicator.get_parent().get_parent() ||
                    !updateImages[kind].image.get_gicon()?.get_file().equal(updateImages[kind].file) ||
                    updateImages[kind].image.get_pixel_size() !== 24))
                throw new Error('Each update indicator and action must be in its corresponding status row.');
            if (!preview && Object.values(updateStatusLabels).some(label => label.get_label() !== 'Not checked yet.'))
                throw new Error('All update statuses must show when they have not been checked.');
            for (const section of [updatesSection, wineSection, battleNetSection, gameSection, externalSection, troubleshooting]) {
                if (section.list.get_selection_mode() !== Gtk.SelectionMode.NONE ||
                    !section.list.get_show_separators() || section.list.get_row_at_index(0).get_activatable())
                    throw new Error('Preferences lists must separate rows and leave keyboard focus to their controls.');
            }
            for (const name of ['install-battlenet', 'launch-battlenet', 'reset-battlenet', 'reinstall-battlenet', 'direct-wow', 'direct-forever',
                'direct-retail-edition', 'direct-forever-edition', 'direct-classic-edition', 'direct-other-edition', 'direct-test-edition',
                'select-wow', 'select-forever',
                'backup-wow', 'restore-wow', 'delete-wow', 'backup-forever', 'restore-forever', 'delete-forever',
                'install-archon', 'launch-archon', 'reinstall-archon', 'uninstall-archon',
                'install-curseforge', 'launch-curseforge', 'reinstall-curseforge', 'uninstall-curseforge',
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
            for (const [widget, expected, parent, page] of [
                [battleNetMenu, ['install-battlenet', 'launch-battlenet', 'reset-battlenet', 'reinstall-battlenet'], battleNetRow, 0],
                [gameMenus.wow, ['direct-wow', 'select-wow', 'backup-wow', 'restore-wow', 'delete-wow'], gameRows.wow, 0],
                [gameMenus.forever, ['direct-forever', 'select-forever', 'backup-forever', 'restore-forever', 'delete-forever'], gameRows.forever, 0],
                [curseforgeMenu, ['install-curseforge', 'launch-curseforge', 'reinstall-curseforge', 'uninstall-curseforge', 'locate-curseforge'], curseforgeRow, 1],
                [archonMenu, ['install-archon', 'launch-archon', 'reinstall-archon', 'uninstall-archon'], archonRow, 1],
                [applicationMenu, ['recreate-shortcuts', 'check-updates', 'show-update-details', 'uninstall'], header, 0],
            ]) {
                sidebar.select_row(sidebar.get_row_at_index(page));
                if (!widget.is_ancestor(parent) ||
                    menuActions(widget.get_menu_model()).join() !== expected.map(name => `app.${name}`).join())
                    throw new Error(`${widget.get_tooltip_text()} has incorrect actions or placement.`);
                widget.popup();
                if (!widget.get_popover()?.get_visible())
                    throw new Error(`${widget.get_tooltip_text()} did not open.`);
                widget.popdown();
            }
            for (const group of variantGroups) {
                if (menuActions(group.menu.get_menu_model()).join() !== `app.direct-${group.id}-edition`)
                    throw new Error(`${group.id} editions must offer a direct launch action.`);
            }
            if (!preview) {
                const originalSetTray = launcher.setTrayEnabled;
                const previousTraySetting = launcher.settings.trayEnabled;
                let trayStopped = false;
                try {
                    launcher.setTrayEnabled = enabled => { launcher.settings.trayEnabled = enabled; };
                    tray = {ready: false, setMenu() {}, stop() { trayStopped = true; }};
                    traySwitch.set_active(true);
                    if (launcher.settings.trayEnabled !== true)
                        throw new Error('The tray switch must persist the enabled state.');
                    traySwitch.set_active(false);
                    if (!trayStopped || launcher.settings.trayEnabled !== false || tray)
                        throw new Error('Disabling tray mode must remove the tray item.');
                } finally {
                    tray = null;
                    launcher.setTrayEnabled = originalSetTray;
                    if (previousTraySetting === undefined)
                        delete launcher.settings.trayEnabled;
                    else
                        launcher.settings.trayEnabled = previousTraySetting;
                    restoringTray = true;
                    traySwitch.set_active(previousTraySetting === true);
                    restoringTray = false;
                }
                const originalSetCompanions = launcher.setCompanionLaunch;
                const previousCompanions = launcher.settings.launchCompanions;
                try {
                    launcher.setCompanionLaunch = enabled => { launcher.settings.launchCompanions = enabled; };
                    companionsSwitch.set_active(true);
                    if (launcher.settings.launchCompanions !== true)
                        throw new Error('The companion switch must enable companion launches.');
                    companionsSwitch.set_active(false);
                    launcher.setCompanionLaunch = () => { throw new Error('simulated preference failure'); };
                    companionsSwitch.set_active(true);
                    if (companionsSwitch.get_active() || launcher.settings.launchCompanions !== false)
                        throw new Error('A failed companion preference change must restore the switch.');
                } finally {
                    launcher.setCompanionLaunch = originalSetCompanions;
                    if (previousCompanions === undefined)
                        delete launcher.settings.launchCompanions;
                    else
                        launcher.settings.launchCompanions = previousCompanions;
                    restoringCompanions = true;
                    companionsSwitch.set_active(previousCompanions === true);
                    restoringCompanions = false;
                }
                const originalBattleNetExe = launcher.battleNetExe;
                launcher.battleNetExe = () => null;
                refresh();
                if (battleNetActions.get_first_child() !== battleNetButton ||
                    battleNetButton.get_next_sibling() !== battleNetMenu ||
                    buttonLabel(battleNetButton) !== 'Install' || !battleNetButton.get_sensitive() ||
                    !app.lookup_action('install-battlenet').get_enabled() || app.lookup_action('launch-battlenet').get_enabled())
                    throw new Error('Missing Battle.net must show an enabled Install button and disable menu Launch.');
                launcher.battleNetExe = () => '/fixture/Battle.net.exe';
                refresh();
                if (buttonLabel(battleNetButton) !== 'Launch' || !battleNetButton.get_sensitive() ||
                    !app.lookup_action('install-battlenet').get_enabled() || !app.lookup_action('launch-battlenet').get_enabled())
                    throw new Error('Installed Battle.net must show an enabled Launch button and both menu actions.');
                launcher.battleNetExe = originalBattleNetExe;
                refresh();
                const originalCompanionExecutable = launcher.executable;
                const selectedCompanion = `curseforge-${curseforgeModes[curseforgeDropdown.get_selected()].id}`;
                const companionInstalled = new Set();
                try {
                    launcher.executable = kind => ['archon', selectedCompanion].includes(kind) ?
                        (companionInstalled.has(kind) ? `/fixture/${kind}` : null) :
                        originalCompanionExecutable.call(launcher, kind);
                    for (const [widget, menu, kind] of [[archonButton, archonMenu, 'archon'],
                        [curseforgeLaunchButton, curseforgeMenu, selectedCompanion]]) {
                        const name = kind === 'archon' ? 'archon' : 'curseforge';
                        runningCompanions.set(kind, []);
                        refresh();
                        if (widget.get_next_sibling() !== menu || buttonLabel(widget) !== 'Install' ||
                            app.lookup_action(`launch-${name}`).get_enabled() ||
                            app.lookup_action(`uninstall-${name}`).get_enabled())
                            throw new Error(`${name} must show Install when missing.`);
                        companionInstalled.add(kind);
                        refresh();
                        if (buttonLabel(widget) !== 'Launch' || !app.lookup_action(`reinstall-${name}`).get_enabled())
                            throw new Error(`${name} must show Launch when installed.`);
                        runningCompanions.set(kind, [{pid: 303, startTime: '100'}]);
                        refresh();
                        if (buttonLabel(widget) !== 'Force Stop' || !widget.has_css_class('destructive-action') ||
                            app.lookup_action(`uninstall-${name}`).get_enabled())
                            throw new Error(`${name} must offer Force Stop when running and disable uninstall.`);
                        runningCompanions.set(kind, []);
                    }
                } finally {
                    launcher.executable = originalCompanionExecutable;
                    runningCompanions.delete('archon');
                    runningCompanions.delete(selectedCompanion);
                    refresh();
                }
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
                testClientsSwitch.set_active(false);
                refresh();
                const classic = variantGroups.find(group => group.id === 'classic');
                const test = variantGroups.find(group => group.id === 'test');
                const other = variantGroups.find(group => group.id === 'other');
                if (classic.kinds.length !== 2 || !classic.button.get_sensitive() ||
                    test.row.get_visible() || other.kinds.join() !== 'wow-future')
                    throw new Error('Production WoW editions are not grouped correctly.');
                const retailImage = applicationImages.find(entry => entry.kind === 'wow').image;
                const classicImage = classic.row.get_child().get_first_child();
                const archonImage = applicationImages.find(entry => entry.kind === 'archon').image;
                if (retailImage.get_gicon()?.get_file().get_path() !== launcher.applicationIcon('wow') ||
                    classicImage.get_gicon()?.get_file().get_path() !== launcher.applicationIcon('wow-classic_era') ||
                    archonImage.get_gicon()?.get_file().get_path() !== launcher.applicationIcon('archon'))
                    throw new Error('WoW and Archon rows must display the bundled artwork.');
                const originalApplicationIcon = launcher.applicationIcon;
                const iconFile = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent()
                    .get_child('data').get_child(`${APP_ID}.svg`).get_path();
                try {
                    launcher.applicationIcon = kind => kind === 'wow' || kind === 'wow-classic_anniversary' ? iconFile : null;
                    refresh();
                    if (retailImage.get_gicon()?.get_file().get_path() !== iconFile ||
                        retailImage.measure(Gtk.Orientation.HORIZONTAL, -1)[1] > 24 ||
                        classicImage.get_icon_name() !== 'applications-games-symbolic')
                        throw new Error('Cached artwork must stay row-sized, with a symbolic fallback for missing icons.');
                    classic.dropdown.set_selected(1);
                    if (classicImage.get_gicon()?.get_file().get_path() !== iconFile)
                        throw new Error('Selecting an edition must update its cached icon immediately.');
                } finally {
                    launcher.applicationIcon = originalApplicationIcon;
                    classic.dropdown.set_selected(0);
                    refresh();
                }
                testClientsSwitch.set_active(true);
                if (!test.row.get_visible() || test.kinds.length !== 2 || !test.button.get_sensitive())
                    throw new Error('PTR / Beta toggle did not reveal detected test clients.');
                launcher.setShowTestClients = () => { throw new Error('simulated preference failure'); };
                testClientsSwitch.set_active(false);
                if (!testClientsSwitch.get_active() || !testClientsSwitch.get_state() || launcher.settings.showTestClients !== true)
                    throw new Error('A failed preference change must restore the test-client switch.');
                launcher.setShowTestClients = show => { launcher.settings.showTestClients = show; };
                testClientsSwitch.set_active(false);
                if (test.row.get_visible())
                    throw new Error('PTR / Beta toggle did not hide test clients.');
                launcher.wowVariants = originalVariants;
                launcher.setShowTestClients = originalToggle;
                if (previousTestSetting === undefined)
                    delete launcher.settings.showTestClients;
                else
                    launcher.settings.showTestClients = previousTestSetting;
                restoringTestClients = true;
                testClientsSwitch.set_active(previousTestSetting === true);
                restoringTestClients = false;
                refresh();
                const fixture = notificationPreview('proton');
                showProtonCheck(fixture.proton);
                if (!updateIndicators.proton.get_visible() || updateIndicators.proton.get_label() !== 'Update available' ||
                    !protonUpdateButton.get_visible() || !updateStatusLabels.proton.get_label().includes('Update available') ||
                    !updatesBadge.get_visible() || updatesBadge.get_label() !== '1' || !updatesSidebarRow.has_css_class('updates-pending'))
                    throw new Error('Proton update indicator and action did not appear in its row.');
                showProtonCheck({...fixture.proton, updateAvailable: false});
                if (updateIndicators.proton.get_visible() || protonUpdateButton.get_visible() ||
                    !updateStatusLabels.proton.get_label().includes('Up to date') ||
                    updatesBadge.get_visible())
                    throw new Error('Up-to-date Proton should not show an update indicator or action.');
                app.lookup_action('uninstall').activate(null);
                const windows = Gtk.Window.get_toplevels();
                const uninstallDialog = Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                    .find(item => item instanceof Gtk.MessageDialog && item.text === 'Uninstall Linux WoW Launcher?');
                if (!uninstallDialog)
                    throw new Error('Uninstall confirmation did not open.');
                uninstallDialog.response(Gtk.ResponseType.CANCEL);
            } else {
                const expectedCount = [preview.launcher?.updateAvailable, preview.proton?.updateAvailable,
                    preview.umu?.updateAvailable,
                    Boolean(preview.driver?.updates?.length || preview.driver?.plan?.onlyUpgrade === false)]
                    .filter(Boolean).length;
                if (updatesBadge.get_visible() !== (expectedCount > 0) ||
                    (expectedCount > 0 && updatesBadge.get_label() !== String(expectedCount)) ||
                    updatesSidebarRow.has_css_class('updates-pending') !== (expectedCount > 0))
                    throw new Error('The Updates badge must count pending update categories, not errors or packages.');
                for (const [kind, result, error] of [['launcher', preview.launcher, preview.launcherError],
                    ['proton', preview.proton, preview.protonError], ['umu', preview.umu, preview.umuError]]) {
                    if (updateIndicators[kind].get_visible() !== Boolean(error || result?.updateAvailable) ||
                        (error && updateIndicators[kind].get_label() !== 'Check failed') ||
                        updateButtons[kind].get_visible() !== Boolean(!error && result?.updateAvailable))
                        throw new Error(`Unexpected ${kind} preview update indicator or action.`);
                }
                const driver = preview.driver;
                const driverAlert = preview.driverError || driver?.updates?.length ||
                    driver?.plan?.onlyUpgrade === false || (driver?.hardware && (!driver.runningVersion || driver.advisory));
                if (updateIndicators.driver.get_visible() !== Boolean(driverAlert) ||
                    (preview.driverError && updateIndicators.driver.get_label() !== 'Check failed') ||
                    driverUpdateButton.get_visible() !== Boolean(!preview.driverError && driver?.plan && driverAlert))
                    throw new Error('Unexpected NVIDIA preview update indicator or action.');
                if (preview.launcherError && !updateStatusLabels.launcher.get_label().includes('failed') ||
                    !preview.launcherError && !updateStatusLabels.launcher.get_label().includes(preview.launcher.updateAvailable ? 'Update available' : 'Up to date'))
                    throw new Error('Launcher status must reflect update check results.');
                for (const [kind, result, error] of [['proton', preview.proton, preview.protonError],
                    ['umu', preview.umu, preview.umuError], ['driver', preview.driver, preview.driverError]]) {
                    const status = updateStatusLabels[kind].get_label();
                    if (error ? !status.includes('failed') :
                        kind === 'driver' ? !status || status === 'Not checked yet.' :
                            result.message ? status !== result.message :
                                !status.includes(result.updateAvailable ? 'available' : 'Up to date'))
                        throw new Error(`${kind} status must reflect its update check result.`);
                }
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
                const originalRunningGames = launcher.runningGames;
                const originalStopGame = launcher.stopGame;
                const originalRunningBattleNet = launcher.runningBattleNet;
                const originalStopBattleNet = launcher.stopBattleNet;
                const previousRunningGames = runningGames;
                const previousRunningBattleNet = runningBattleNet;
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
                        const originalStopWine = launcher.stopWine;
                        let wineStops = 0;
                        launcher.stopWine = async () => { wineStops++; };
                        try {
                            for (const response of [Gtk.ResponseType.CANCEL, Gtk.ResponseType.ACCEPT]) {
                                const stopping = stopWineAction();
                                await idle();
                                const windows = Gtk.Window.get_toplevels();
                                const dialog = Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                                    .find(item => item instanceof Gtk.MessageDialog && item.text === 'Force stop all Wine/Proton apps?');
                                if (!dialog)
                                    throw new Error('Stopping the shared Wine session must request confirmation.');
                                dialog.response(response);
                                await stopping;
                                if (wineStops !== (response === Gtk.ResponseType.ACCEPT ? 1 : 0))
                                    throw new Error('The shared Wine session must only stop after acceptance.');
                            }
                        } finally {
                            launcher.stopWine = originalStopWine;
                        }
                        const originalBattleNetExe = launcher.battleNetExe;
                        const originalInstallBattleNet = launcher.installBattleNet;
                        const originalBattleNetPrepare = launcher.prepareKind;
                        let battleNetInstalled = false;
                        let installs = 0;
                        let launches = 0;
                        try {
                            launcher.battleNetExe = () => battleNetInstalled ? '/fixture/Battle.net.exe' : null;
                            launcher.installBattleNet = async () => { installs++; battleNetInstalled = true; };
                            launcher.prepareKind = async kind => {
                                if (kind !== 'battlenet')
                                    throw new Error('Wrong launch target.');
                                launches++;
                                throw new Error('simulated Battle.net launch');
                            };
                            refresh();
                            battleNetButton.emit('clicked');
                            await idle();
                            if (installs !== 1 || buttonLabel(battleNetButton) !== 'Launch')
                                throw new Error('Battle.net primary Install must install and switch to Launch.');
                            battleNetButton.emit('clicked');
                            await idle();
                            if (launches !== 1)
                                throw new Error('Battle.net primary Launch must launch the installed application.');
                            app.lookup_action('install-battlenet').activate(null);
                            await idle();
                            app.lookup_action('launch-battlenet').activate(null);
                            await idle();
                            if (installs !== 2 || launches !== 2)
                                throw new Error('Battle.net menu actions must dispatch install and launch.');
                        } finally {
                            launcher.battleNetExe = originalBattleNetExe;
                            launcher.installBattleNet = originalInstallBattleNet;
                            launcher.prepareKind = originalBattleNetPrepare;
                            refresh();
                        }
                        let finishOperation;
                        const task = perform(() => new Promise(resolve => { finishOperation = resolve; }), 'Test operation');
                        if (progress.get_opacity() !== 1 || !progressTimer || status.get_label() !== 'Test operation...' ||
                            interactiveAreas.some(area => area.get_sensitive()) ||
                            detailActions.some(action => action.get_enabled()) ||
                            maintenanceActions.some(([action]) => action.get_enabled()) ||
                            itemActions.some(action => action.get_enabled()) || checkUpdatesAction.get_enabled())
                            throw new Error('Processing must show progress and disable every interactive area.');
                        tray = {ready: true, setMenu() {}};
                        window.emit('close-request');
                        if (window.get_visible() || !busy)
                            throw new Error('Closing with an available tray must hide the window without quitting an operation.');
                        trayAvailability(false);
                        if (!window.get_visible())
                            throw new Error('Losing the tray host must restore a hidden window.');
                        tray = null;
                        window.emit('close-request');
                        await idle();
                        const quitWindows = Gtk.Window.get_toplevels();
                        const quitDialog = Array.from({length: quitWindows.get_n_items()}, (_, index) => quitWindows.get_item(index))
                            .find(item => item instanceof Gtk.MessageDialog && item.text === 'Quit during an operation?');
                        if (!quitDialog)
                            throw new Error('Closing during an operation must offer a quit confirmation.');
                        quitDialog.response(Gtk.ResponseType.CANCEL);
                        await idle();
                        if (!window.get_visible() || !busy)
                            throw new Error('Cancelling quit must keep the active operation and window open.');
                        const originalQuit = app.quit;
                        let quitRequested = false;
                        const previousQuitting = quitting;
                        try {
                            app.quit = () => { quitRequested = true; };
                            window.emit('close-request');
                            await idle();
                            const confirmations = Gtk.Window.get_toplevels();
                            const acceptedQuit = Array.from({length: confirmations.get_n_items()}, (_, index) =>
                                confirmations.get_item(index))
                                .find(item => item instanceof Gtk.MessageDialog && item.text === 'Quit during an operation?');
                            if (!acceptedQuit)
                                throw new Error('Quit confirmation did not reopen.');
                            acceptedQuit.response(Gtk.ResponseType.ACCEPT);
                            await idle();
                            if (!quitRequested)
                                throw new Error('Confirming quit must terminate the launcher even during an operation.');
                        } finally {
                            app.quit = originalQuit;
                            quitting = previousQuitting;
                        }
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
                        const gameFixture = new Map([['wow', [{pid: 101, startTime: '100'}]]]);
                        let forceStops = 0;
                        launcher.runningGames = () => gameFixture;
                        launcher.stopGame = async (kind, processes) => {
                            if (kind !== 'wow' || processes[0].pid !== 101)
                                throw new Error('Force stop selected the wrong game.');
                            forceStops++;
                            gameFixture.delete(kind);
                        };
                        const messageDialog = text => {
                            const windows = Gtk.Window.get_toplevels();
                            return Array.from({length: windows.get_n_items()}, (_, index) => windows.get_item(index))
                                .find(item => item instanceof Gtk.MessageDialog && item.text === text);
                        };
                        const originalCompanionExecutable = launcher.executable;
                        const originalCompanionScan = launcher.runningCompanion;
                        const originalArchonInstall = launcher.installArchon;
                        const originalCurseforgeInstall = launcher.curseforge.install;
                        const originalCompanionPrepare = launcher.prepareKind;
                        const selectedMode = curseforgeModes[curseforgeDropdown.get_selected()].id;
                        const installedCompanions = new Set();
                        const preparedCompanions = [];
                        try {
                            launcher.runningCompanion = () => [];
                            launcher.executable = kind => ['archon', `curseforge-${selectedMode}`].includes(kind) ?
                                (installedCompanions.has(kind) ? `/fixture/${kind}` : null) :
                                originalCompanionExecutable.call(launcher, kind);
                            launcher.installArchon = async () => { installedCompanions.add('archon'); };
                            launcher.curseforge.install = async mode => { installedCompanions.add(`curseforge-${mode}`); };
                            launcher.prepareKind = async kind => {
                                preparedCompanions.push(kind);
                                throw new Error('simulated companion launch');
                            };
                            checkRunningGames();
                            archonButton.emit('clicked');
                            await idle();
                            if (buttonLabel(archonButton) !== 'Launch')
                                throw new Error('Archon Install must switch to Launch.');
                            archonButton.emit('clicked');
                            await idle();
                            curseforgeLaunchButton.emit('clicked');
                            await idle();
                            messageDialog('Install CurseForge?').response(Gtk.ResponseType.ACCEPT);
                            await idle();
                            if (buttonLabel(curseforgeLaunchButton) !== 'Launch')
                                throw new Error('CurseForge Install must switch to Launch.');
                            curseforgeLaunchButton.emit('clicked');
                            await idle();
                            if (preparedCompanions.join() !== `archon,curseforge-${selectedMode}`)
                                throw new Error('Companion Launch buttons must launch the selected application.');
                        } finally {
                            launcher.executable = originalCompanionExecutable;
                            launcher.runningCompanion = originalCompanionScan;
                            launcher.installArchon = originalArchonInstall;
                            launcher.curseforge.install = originalCurseforgeInstall;
                            launcher.prepareKind = originalCompanionPrepare;
                        }
                        const originalRunningCompanion = launcher.runningCompanion;
                        const originalStopCompanion = launcher.stopCompanion;
                        let companionStops = 0;
                        try {
                            launcher.runningCompanion = () => [{pid: 303, startTime: '100'}];
                            launcher.stopCompanion = async (kind, processes) => {
                                if (kind !== 'archon' || processes[0].pid !== 303)
                                    throw new Error('Force stop selected the wrong companion.');
                                companionStops++;
                            };
                            const cancelCompanion = stopCompanionAction('archon', 'Archon');
                            await idle();
                            messageDialog('Force stop Archon?').response(Gtk.ResponseType.CANCEL);
                            await cancelCompanion;
                            const acceptCompanion = stopCompanionAction('archon', 'Archon');
                            await idle();
                            messageDialog('Force stop Archon?').response(Gtk.ResponseType.ACCEPT);
                            await acceptCompanion;
                            if (companionStops !== 1)
                                throw new Error('Companion force stop must require confirmation.');
                        } finally {
                            launcher.runningCompanion = originalRunningCompanion;
                            launcher.stopCompanion = originalStopCompanion;
                        }
                        let battleNetProcesses = [{pid: 202, name: 'battle.net.exe', startTime: '100'}];
                        let battleNetStops = 0;
                        launcher.runningBattleNet = () => battleNetProcesses;
                        launcher.stopBattleNet = async processes => {
                            if (processes[0].pid !== 202)
                                throw new Error('Force stop selected the wrong Battle.net process.');
                            battleNetStops++;
                            battleNetProcesses = [];
                        };
                        checkRunningGames();
                        if (buttonLabel(battleNetButton) !== 'Force Stop' ||
                            !battleNetButton.has_css_class('destructive-action') ||
                            app.lookup_action('launch-battlenet').get_enabled())
                            throw new Error('Running Battle.net must show Force Stop and disable menu Launch.');
                        const cancelledBattleStop = battleNetAction();
                        await idle();
                        messageDialog('Force stop Battle.net?').response(Gtk.ResponseType.CANCEL);
                        await cancelledBattleStop;
                        if (battleNetStops || buttonLabel(battleNetButton) !== 'Force Stop')
                            throw new Error('Cancelling Battle.net force stop must leave it running.');
                        const acceptedBattleStop = battleNetAction();
                        await idle();
                        messageDialog('Force stop Battle.net?').response(Gtk.ResponseType.ACCEPT);
                        await acceptedBattleStop;
                        if (battleNetStops !== 1 || battleNetButton.has_css_class('destructive-action'))
                            throw new Error('Confirmed Battle.net force stop must restore the normal button.');
                        launcher.runningBattleNet = originalRunningBattleNet;
                        launcher.stopBattleNet = originalStopBattleNet;
                        checkRunningGames();
                        const retailButton = launchControls.find(([, kind]) => kind === 'wow')[0];
                        const foreverButton = launchControls.find(([, kind]) => kind === 'forever')[0];
                        if (buttonLabel(retailButton) !== 'Force Stop' || !retailButton.has_css_class('destructive-action') ||
                            buttonContents.get(retailButton).image.get_icon_name() !== 'media-playback-stop-symbolic' ||
                            buttonLabel(foreverButton) !== 'Launch')
                            throw new Error('Only the detected game must show Force Stop.');
                        const cancelledStop = gameAction('wow');
                        await idle();
                        messageDialog('Force stop World of Warcraft?').response(Gtk.ResponseType.CANCEL);
                        await cancelledStop;
                        if (forceStops || buttonLabel(retailButton) !== 'Force Stop')
                            throw new Error('Force Stop cancellation must leave the game running.');
                        const acceptedStop = gameAction('wow');
                        await idle();
                        messageDialog('Force stop World of Warcraft?').response(Gtk.ResponseType.ACCEPT);
                        await acceptedStop;
                        if (forceStops !== 1 || buttonLabel(retailButton) !== 'Launch' || retailButton.has_css_class('destructive-action') ||
                            buttonContents.get(retailButton).image.get_icon_name() !== 'media-playback-start-symbolic')
                            throw new Error('A confirmed stop must restore Launch.');
                        const originalEnsureGame = launcher.ensureGameForLaunch;
                        const originalPrepareKind = launcher.prepareKind;
                        try {
                            launcher.ensureGameForLaunch = async () => {
                                gameFixture.set('wow', [{pid: 101, startTime: '100'}]);
                                return true;
                            };
                            launcher.prepareKind = async () => { throw new Error('A game found running during setup must not launch twice.'); };
                            await launch('wow');
                        } finally {
                            launcher.ensureGameForLaunch = originalEnsureGame;
                            launcher.prepareKind = originalPrepareKind;
                            gameFixture.delete('wow');
                        }
                        const originalPrepareBattleGame = launcher.prepareBattleNetGame;
                        const originalCompanionMode = launcher.companionCurseforgeMode;
                        const originalSpawnManaged = spawnManaged;
                        const originalCompanions = launcher.settings.launchCompanions;
                        const originalGameBattleExe = launcher.battleNetExe;
                        try {
                            const starts = [];
                            launcher.settings.launchCompanions = true;
                            launcher.battleNetExe = () => '/fixture/Battle.net.exe';
                            launcher.ensureGameForLaunch = async () => true;
                            launcher.companionCurseforgeMode = () => 'appimage';
                            launcher.prepareKind = async kind => ({kind});
                            launcher.prepareBattleNetGame = async kind => ({kind, manual: kind !== 'wow'});
                            spawnManaged = (name, prepared) => { starts.push([name, prepared.kind]); };
                            await launch('wow');
                            if (starts.map(([name, kind]) => `${name}:${kind}`).join() !==
                                'Archon:archon,CurseForge:curseforge-appimage,Battle.net:wow')
                                throw new Error('Enabled companions must start before the Battle.net game request.');
                            starts.length = 0;
                            launcher.prepareKind = async kind => {
                                if (kind === 'archon')
                                    throw new Error('not installed');
                                return {kind};
                            };
                            await launch('wow', true);
                            if (starts.map(([name, kind]) => `${name}:${kind}`).join() !==
                                'CurseForge:curseforge-appimage,World of Warcraft:wow' ||
                                !status.get_label().includes('Archon could not start: not installed'))
                                throw new Error('A missing companion must warn without blocking a direct launch.');
                            starts.length = 0;
                            launcher.settings.launchCompanions = false;
                            await launch('wow-classic_era');
                            if (starts.length !== 1 || starts[0][0] !== 'Battle.net' ||
                                !status.get_label().includes('select WoW Classic Era and press Play'))
                                throw new Error('Unsupported Battle.net editions must request manual selection.');
                        } finally {
                            launcher.ensureGameForLaunch = originalEnsureGame;
                            launcher.prepareKind = originalPrepareKind;
                            launcher.prepareBattleNetGame = originalPrepareBattleGame;
                            launcher.companionCurseforgeMode = originalCompanionMode;
                            launcher.battleNetExe = originalGameBattleExe;
                            if (originalCompanions === undefined)
                                delete launcher.settings.launchCompanions;
                            else
                                launcher.settings.launchCompanions = originalCompanions;
                            spawnManaged = originalSpawnManaged;
                        }
                        for (const [response, expected] of [[1001, 'locate'], [1002, 'install'], [Gtk.ResponseType.CANCEL, null]]) {
                            const setup = chooseGameSetup('forever');
                            await idle();
                            messageDialog('World of Warcraft Forever is not installed or located').response(response);
                            if (await setup !== expected)
                                throw new Error('Game setup prompt returned an incorrect action.');
                        }
                        launcher.runningGames = originalRunningGames;
                        launcher.stopGame = originalStopGame;
                        runningGames = previousRunningGames;
                        launcher.runningBattleNet = originalRunningBattleNet;
                        launcher.stopBattleNet = originalStopBattleNet;
                        runningBattleNet = previousRunningBattleNet;
                        refresh();
                        const originalRepairPlan = drivers.planRepair;
                        const originalRepair = drivers.repair;
                        const originalResetBattleNet = launcher.resetBattleNet;
                        const originalTroubleCompanion = launcher.runningCompanion;
                        let repairs = 0;
                        let resets = 0;
                        try {
                            launcher.runningGames = () => new Map();
                            launcher.runningBattleNet = () => [];
                            launcher.runningCompanion = () => [];
                            launcher.resetBattleNet = async () => { resets++; };
                            const fixture = {recommended: 'nvidia-driver-620-open',
                                operations: ['Inst nvidia-driver-620-open (620 Ubuntu)'],
                                secureBoot: 'SecureBoot enabled'};
                            drivers.planRepair = async () => fixture;
                            drivers.repair = async plan => {
                                if (plan !== fixture)
                                    throw new Error('Wrong NVIDIA repair plan.');
                                repairs++;
                            };
                            const cancelledRepair = repairNvidia();
                            await idle();
                            const repairDialog = dialogByTitle('Repair NVIDIA drivers?');
                            const repairBuffer = repairDialog?.get_content_area().get_first_child().get_child().get_buffer();
                            if (!repairBuffer || !repairBuffer.get_text(repairBuffer.get_start_iter(), repairBuffer.get_end_iter(), true)
                                .includes(fixture.operations[0]))
                                throw new Error('NVIDIA confirmation must show the package plan.');
                            repairDialog.response(Gtk.ResponseType.CANCEL);
                            await cancelledRepair;
                            const acceptedRepair = repairNvidia();
                            await idle();
                            dialogByTitle('Repair NVIDIA drivers?').response(Gtk.ResponseType.ACCEPT);
                            await acceptedRepair;
                            const cancelledReset = resetBattleNetAction();
                            await idle();
                            messageDialog('Reset Battle.net?').response(Gtk.ResponseType.CANCEL);
                            await cancelledReset;
                            const acceptedReset = resetBattleNetAction();
                            await idle();
                            messageDialog('Reset Battle.net?').response(Gtk.ResponseType.ACCEPT);
                            await acceptedReset;
                            if (repairs !== 1 || resets !== 1)
                                throw new Error('Troubleshooting actions must require confirmation.');
                        } finally {
                            drivers.planRepair = originalRepairPlan;
                            drivers.repair = originalRepair;
                            launcher.resetBattleNet = originalResetBattleNet;
                            launcher.runningGames = originalRunningGames;
                            launcher.runningBattleNet = originalRunningBattleNet;
                            launcher.runningCompanion = originalTroubleCompanion;
                            runningGames = previousRunningGames;
                            runningBattleNet = previousRunningBattleNet;
                            refresh();
                        }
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
                                status.get_label() !== 'Some update checks failed. See Updates for details.' ||
                                !updateIndicators.launcher.get_visible() ||
                                updateIndicators.launcher.get_label() !== 'Check failed' ||
                                launcherUpdateButton.get_visible())
                                throw new Error('Failed update checks must restore controls and show their failure.');
                            launcher.selfUpdate.check = async () => updateFixture.launcher;
                            await perform(async () => {
                                await checkUpdates(true);
                                if (progress.get_opacity() !== 1 || interactiveAreas.some(area => area.get_sensitive()))
                                    throw new Error('Nested update checks must not end the active operation.');
                            }, 'Nested update check');
                            if (progress.get_opacity() !== 0 || !applicationMenu.get_sensitive())
                                throw new Error('Nested update checks must restore controls after the operation.');
                            const originalSendNotification = app.send_notification;
                            const sentNotifications = [];
                            try {
                                app.send_notification = id => sentNotifications.push(id);
                                launcher.checkProtonUpdate = async () => notificationPreview('proton').proton;
                                tray = {ready: true, setMenu() {}};
                                window.hide();
                                await checkUpdates();
                                if (window.get_visible() || !sentNotifications.includes('proton-update'))
                                    throw new Error('Hidden update checks must publish notifications without reopening the window.');
                                app.lookup_action('show-proton-updates').activate(null);
                                if (!window.get_visible())
                                    throw new Error('Activating an update notification must reopen the window.');
                                messageDialog('Proton-CachyOS updates').response(Gtk.ResponseType.CLOSE);
                            } finally {
                                window.present();
                                tray = null;
                                app.send_notification = originalSendNotification;
                                notified.delete('proton-update');
                            }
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
                        launcher.runningGames = originalRunningGames;
                        launcher.stopGame = originalStopGame;
                        runningGames = previousRunningGames;
                        launcher.runningBattleNet = originalRunningBattleNet;
                        launcher.stopBattleNet = originalStopBattleNet;
                        runningBattleNet = previousRunningBattleNet;
                    }
                };
                checkPicker().then(() => {
                    print('GTK window, Windows copy picker and update indicators verified.');
                    app.quit();
                }, error => {
                    logError(error);
                    imports.system.exit(1);
                });
            } else {
                print('GTK window, contextual menus and update indicators verified.');
                app.quit();
            }
            return GLib.SOURCE_REMOVE;
        });
    } else if (!preview) {
        checkRunningGames();
        GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            checkRunningGames();
            return GLib.SOURCE_CONTINUE;
        });
        checkScheduledUpdates();
        GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            checkScheduledUpdates();
            return GLib.SOURCE_CONTINUE;
        });
    }
});

app.connect('shutdown', () => {
    quitting = true;
    disableTray();
});

if (args[0] === '--launch') {
    let failed = false;
    await Promise.resolve().then(async () => {
        const backend = new Launcher(report, confirmPackages);
        launcher = backend;
        if (isWowKind(args[1])) {
            runningGames = backend.runningGames();
            await launch(args[1]);
        } else {
            const {argv, options} = await backend.prepareKind(args[1]);
            await backend.run(argv, options);
            backend.shortcuts();
        }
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
