import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Tray} from '../src/tray.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function until(predicate) {
    return new Promise((resolve, reject) => {
        let attempts = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
            if (predicate()) {
                resolve();
                return GLib.SOURCE_REMOVE;
            }
            if (++attempts >= 250) {
                reject(new Error('Timed out waiting for tray D-Bus state.'));
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    });
}

function call(destination, path, iface, method, parameters, replyType) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(destination, path, iface, method, parameters,
            replyType ? new GLib.VariantType(replyType) : null, Gio.DBusCallFlags.NONE, 5000, null,
            (connection, result) => {
                try {
                    resolve(connection.call_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
}

const watcherXml = `<node><interface name="org.kde.StatusNotifierWatcher">
  <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
  <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  <signal name="StatusNotifierHostRegistered"/>
  <signal name="StatusNotifierHostUnregistered"/>
</interface></node>`;
let host = true;
let registered;
let watcher;
const owner = Gio.bus_own_name(Gio.BusType.SESSION, 'org.kde.StatusNotifierWatcher', Gio.BusNameOwnerFlags.NONE,
    connection => {
        watcher = Gio.DBusExportedObject.wrapJSObject(watcherXml, {
            get IsStatusNotifierHostRegistered() { return host; },
            RegisterStatusNotifierItem(name) { registered = name; },
        });
        watcher.export(connection, '/StatusNotifierWatcher');
    }, null, () => { throw new Error('Run tray tests under a private D-Bus session.'); });

let tray;
try {
    await until(() => watcher);
    const availability = [];
    const errors = [];
    let activated = 0;
    let selected = 0;
    tray = new Tray('launcher-icon', () => activated++, value => availability.push(value), error => errors.push(error));
    tray.setMenu([
        {key: 'open', label: 'Open', action: () => selected++},
        {key: 'games', label: 'Launch', children: [
            {key: 'wow', label: 'World of Warcraft', action: () => selected += 10},
            {key: 'disabled', label: 'Unavailable', enabled: false, action: () => selected += 100},
        ]},
    ]);
    tray.start();
    await until(() => tray.ready && registered);
    const properties = await call(registered, '/StatusNotifierItem', 'org.freedesktop.DBus.Properties', 'Get',
        new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconName']), '(v)');
    assert(properties.deep_unpack()[0].deep_unpack() === 'launcher-icon', 'Tray must publish its icon');
    await call(registered, '/StatusNotifierItem', 'org.kde.StatusNotifierItem', 'Activate',
        new GLib.Variant('(ii)', [0, 0]), '()');
    assert(activated === 1, 'Activating the tray icon must open the launcher');
    const layout = await call(registered, '/MenuBar', 'com.canonical.dbusmenu', 'GetLayout',
        new GLib.Variant('(iias)', [0, -1, []]), '(u(ia{sv}av))');
    const [, root] = layout.deep_unpack();
    const children = root[2].map(child => child.deep_unpack());
    assert(children.length === 2 && children[1][1].label.deep_unpack() === 'Launch',
        'The tray must expose the menu and submenu through D-Bus');
    const games = children[1][2].map(child => child.deep_unpack());
    for (const id of [games[0][0], games[1][0]])
        await call(registered, '/MenuBar', 'com.canonical.dbusmenu', 'Event',
            new GLib.Variant('(isvu)', [id, 'clicked', new GLib.Variant('s', ''), 0]), '()');
    assert(selected === 10, 'Only enabled menu actions may execute');
    host = false;
    watcher.emit_signal('StatusNotifierHostUnregistered', null);
    await until(() => !tray.ready);
    host = true;
    watcher.emit_signal('StatusNotifierHostRegistered', null);
    await until(() => tray.ready);
    assert(availability.join() === 'true,false,true' && !errors.length,
        'Host disappearance and recovery must be reported');
    print('Tray D-Bus tests passed.');
} finally {
    tray?.stop();
    watcher?.unexport();
    Gio.bus_unown_name(owner);
}
