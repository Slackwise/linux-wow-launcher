import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const temporary = GLib.dir_make_tmp('linux-wow-launcher-notifications-tests-XXXXXX');
GLib.setenv('XDG_DATA_HOME', `${temporary}/data`, true);
GLib.setenv('XDG_CONFIG_HOME', `${temporary}/config`, true);
GLib.setenv('GIO_USE_VFS', 'local', true);
GLib.setenv('GTK_A11Y', 'none', true);
const {APP_ID, installLauncherDesktop, launcherIconName, startProcess, finishProcess} = await import('../src/core.js');
const {notificationPreview, publishUpdateNotifications} = await import('../src/notifications.js');
const received = [];
const objects = [];
const owners = [];
let sequence = 0;

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function assertWindowSizing(output) {
    const match = output.match(/Window sizing: content=(\d+), viewport=(\d+), total=(\d+), monitor=(\d+)/);
    assert(match, 'Smoke test must report measured window sizing');
    const [, content, viewport, total, monitor] = match.map(Number);
    if (monitor >= content + 120)
        assert(total <= viewport + 1, `Content that fits on the screen must not scroll: ${match[0]}`);
    if (content > monitor)
        assert(total > viewport, 'Content larger than the screen must remain scrollable');
}

function own(name, path, xml, implementation) {
    return new Promise((resolve, reject) => {
        const owner = Gio.bus_own_name(Gio.BusType.SESSION, name, Gio.BusNameOwnerFlags.NONE,
            connection => {
                const object = Gio.DBusExportedObject.wrapJSObject(xml, implementation);
                object.export(connection, path);
                objects.push(object);
            }, () => resolve(), () => reject(new Error('Run notification tests under dbus-run-session, not your real desktop bus.')));
        owners.push(owner);
    });
}

let failed = false;
try {
    Gtk.init();
    const iconRoot = `${temporary}/data/icons`;
    GLib.mkdir_with_parents(`${iconRoot}/hicolor/scalable/apps`, 0o755);
    const theme = new Gtk.IconTheme();
    theme.set_theme_name('hicolor');
    theme.set_search_path([iconRoot, ...GLib.get_system_data_dirs().map(dir => `${dir}/icons`)]);
    const iconName = launcherIconName();
    assert(!theme.has_icon(iconName), 'Test icon must not exist before installation');
    await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
    installLauncherDesktop('/usr/bin/gjs');
    assert(GLib.file_test(`${iconRoot}/hicolor/scalable/apps/${iconName}.svg`, GLib.FileTest.EXISTS),
        `Installed icon is missing from ${iconRoot}`);
    const appInfo = Gio.AppInfo.get_all().find(info => info.get_id() === `${APP_ID}.desktop`);
    const desktopIcon = appInfo?.get_icon();
    assert(desktopIcon instanceof Gio.FileIcon &&
        desktopIcon.get_file().get_path() === `${iconRoot}/hicolor/scalable/apps/${iconName}.svg`,
    'Desktop entries must load the current artwork directly, even before icon themes rescan');
    await new Promise((resolve, reject) => {
        let attempts = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            if (theme.has_icon(iconName)) {
                resolve();
                return GLib.SOURCE_REMOVE;
            }
            if (++attempts >= 100) {
                reject(new Error('A running icon theme did not discover the newly installed icon'));
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    });
    const iconFile = theme.lookup_icon(iconName, null, 64, 1, Gtk.TextDirection.NONE, 0).get_file();
    assert(iconFile?.get_path() === `${iconRoot}/hicolor/scalable/apps/${iconName}.svg`,
        'The running icon theme must resolve the installed artwork');
    const sent = [];
    const withdrawn = [];
    const fakeApp = {
        send_notification: id => sent.push(id),
        withdraw_notification: id => withdrawn.push(id),
    };
    const notified = new Map();
    const fixture = notificationPreview('arch');
    publishUpdateNotifications(fakeApp, fixture.proton, fixture.driver, notified);
    publishUpdateNotifications(fakeApp, fixture.proton, fixture.driver, notified);
    assert(sent.length === 2, 'Repeated checks must not duplicate update toasts');
    publishUpdateNotifications(fakeApp, null, null, notified);
    assert(withdrawn.length === 0, 'Failed checks must not withdraw previous updates');
    const current = notificationPreview('up-to-date');
    publishUpdateNotifications(fakeApp, current.proton, current.driver, notified);
    assert(withdrawn.length === 2, 'Resolved updates must withdraw stale toasts');
    const umuFixture = notificationPreview('umu');
    publishUpdateNotifications(fakeApp, null, null, notified, false, umuFixture.umu);
    publishUpdateNotifications(fakeApp, null, null, notified, false, umuFixture.umu);
    assert(sent.filter(id => id === 'umu-update').length === 1, 'UMU toasts must be deduplicated');
    publishUpdateNotifications(fakeApp, null, null, notified, false, current.umu);
    assert(withdrawn.includes('umu-update'), 'Resolved UMU updates must withdraw stale toasts');
    await own('org.gtk.Notifications', '/org/gtk/Notifications',
        `<node><interface name="org.gtk.Notifications">
        <method name="AddNotification"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/></method>
        <method name="RemoveNotification"><arg type="s" direction="in"/><arg type="s" direction="in"/></method>
        </interface></node>`, {
            AddNotification(appId, id, payload) {
                assert(appId === APP_ID, 'Toast must use the launcher application identity');
                received.push({id, title: payload.title.deep_unpack(), body: payload.body.deep_unpack(),
                    action: payload['default-action']?.deep_unpack()});
            },
            RemoveNotification() {},
        });
    await own('org.freedesktop.Notifications', '/org/freedesktop/Notifications',
        `<node><interface name="org.freedesktop.Notifications">
        <method name="GetCapabilities"><arg type="as" direction="out"/></method>
        <method name="GetServerInformation"><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/></method>
        <method name="Notify">
        <arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/>
        <arg type="s" direction="in"/><arg type="as" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/>
        <arg type="u" direction="out"/></method>
        <method name="CloseNotification"><arg type="u" direction="in"/></method>
        <signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal>
        <signal name="NotificationClosed"><arg type="u"/><arg type="u"/></signal>
        </interface></node>`, {
            GetCapabilities: () => ['actions', 'body'],
            GetServerInformation: () => ['test', 'test', '1', '1.2'],
            Notify(_name, _replaces, _icon, title, body, actions) {
                received.push({title, body, actions});
                return ++sequence;
            },
            CloseNotification() {},
        });
    const root = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
    const smokeOutput = await finishProcess(startProcess(['gjs', '-m', `${root}/src/main.js`, '--smoke-test']));
    assertWindowSizing(smokeOutput);
    assert(received.length === 0, 'Normal smoke tests must not send toasts');
    for (const scenario of ['launcher', 'umu', 'arch', 'ubuntu', 'fedora', 'up-to-date', 'errors']) {
        received.length = 0;
        const output = await finishProcess(startProcess(['gjs', '-m', `${root}/src/main.js`, '--smoke-test',
            `--test-update-notifications=${scenario}`]));
        assertWindowSizing(output);
        const expected = ['up-to-date', 'errors'].includes(scenario) ? 0 : ['umu', 'launcher'].includes(scenario) ? 1 : 2;
        assert(received.length === expected, `Expected ${expected} native toasts for ${scenario}, got ${received.length}`);
        if (scenario === 'launcher') {
            const note = received.find(item => item.title.includes('Linux WoW Launcher'));
            assert(note && note.body.includes('PREVIEW'), 'Launcher preview toast must reach the notification service');
            if (note.action)
                assert(note.action === 'app.show-launcher-updates', 'Launcher toast must open update details');
        } else if (scenario === 'umu') {
            const umu = received.find(note => note.title.includes('UMU'));
            assert(umu && umu.body.includes('PREVIEW'), 'UMU preview toast must reach the notification service');
            if (umu.action)
                assert(umu.action === 'app.show-umu-updates', 'UMU toast must open details');
        } else if (expected) {
            assert(received.some(note => note.title.includes('Proton-CachyOS')), 'Proton toast must reach the notification service');
            const driver = received.find(note => note.title.includes('NVIDIA'));
            assert(driver && driver.body.includes('PREVIEW'), 'Driver toast must be visibly marked as a preview');
            if (driver.action)
                assert(driver.action === 'app.show-driver-updates', 'Driver toast must open details, not install updates');
            if (scenario === 'arch')
                assert(driver.body.includes('distro system tools'), 'Arch toast must give advice, not offer an automatic update');
        }
    }
    print('Native system toasts and in-app notice previews verified.');
} catch (error) {
    failed = true;
    logError(error);
} finally {
    objects.forEach(object => object.unexport());
    owners.forEach(owner => Gio.bus_unown_name(owner));
    const cleanup = Gio.Subprocess.new(['rm', '-rf', '--', temporary], Gio.SubprocessFlags.NONE);
    cleanup.wait_check(null);
}
if (failed)
    imports.system.exit(1);
