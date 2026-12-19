import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {APP_ID, Launcher, startProcess, finishProcess} from './core.js';

const args = ARGV;
const app = new Gtk.Application({application_id: APP_ID, flags: Gio.ApplicationFlags.NON_UNIQUE});
let launcher;
let window;
let status;
let busy = false;
const controls = [];
const launchControls = [];
const maintenanceActions = [];
const running = new Set();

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
        button.set_sensitive(!busy && Boolean(launcher.executable(kind)));
    for (const control of controls)
        control.set_sensitive(!busy);
    for (const [action, kind] of maintenanceActions)
        action.set_enabled(!busy && !running.size && (!kind || Boolean(launcher.executable(kind))));
}

async function perform(operation) {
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
    box.append(button('Check / install latest Proton-CachyOS', async () => {
        await launcher.ensureProton(true);
        report(`Proton-CachyOS ${launcher.proton.version} is ready.`);
    }));
    status = new Gtk.Label({
        label: 'Ready. Install Battle.net to get started. Downloads happen only when requested.',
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
    if (args[0] === '--smoke-test') {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            if (!window.get_visible())
                throw new Error('GTK window did not open.');
            for (const name of ['reset-battlenet', 'reinstall-battlenet', 'locate-wow', 'backup-wow', 'restore-wow', 'delete-wow', 'recreate-shortcuts']) {
                if (!app.lookup_action(name))
                    throw new Error(`Utility action is missing: ${name}`);
            }
            utilities.popup();
            if (!utilities.get_popover()?.get_visible())
                throw new Error('Utilities menu did not open.');
            print('GTK window and utilities menu opened successfully.');
            app.quit();
            return GLib.SOURCE_REMOVE;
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
} else if (args.length && args[0] !== '--smoke-test') {
    printerr('Usage: linux-wow-launcher [--launch battlenet|archon|wow|forever]');
    imports.system.exit(2);
} else {
    app.run([]);
}
