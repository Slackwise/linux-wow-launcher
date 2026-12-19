import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const WATCHER = 'org.kde.StatusNotifierWatcher';
const ITEM = 'org.kde.StatusNotifierItem';
const ITEM_PATH = '/StatusNotifierItem';
const MENU = 'com.canonical.dbusmenu';
const MENU_PATH = '/MenuBar';

const itemXml = `<node><interface name="${ITEM}">
  <property name="Category" type="s" access="read"/>
  <property name="Id" type="s" access="read"/>
  <property name="Title" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="WindowId" type="u" access="read"/>
  <property name="IconName" type="s" access="read"/>
  <property name="IconPixmap" type="a(iiay)" access="read"/>
  <property name="OverlayIconName" type="s" access="read"/>
  <property name="OverlayIconPixmap" type="a(iiay)" access="read"/>
  <property name="AttentionIconName" type="s" access="read"/>
  <property name="AttentionIconPixmap" type="a(iiay)" access="read"/>
  <property name="AttentionMovieName" type="s" access="read"/>
  <property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
  <property name="ItemIsMenu" type="b" access="read"/>
  <property name="Menu" type="o" access="read"/>
  <method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
</interface></node>`;

const menuXml = `<node><interface name="${MENU}">
  <property name="Version" type="u" access="read"/>
  <property name="TextDirection" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="IconThemePath" type="as" access="read"/>
  <method name="GetLayout">
    <arg type="i" direction="in"/><arg type="i" direction="in"/><arg type="as" direction="in"/>
    <arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/>
  </method>
  <method name="GetGroupProperties">
    <arg type="ai" direction="in"/><arg type="as" direction="in"/><arg type="a(ia{sv})" direction="out"/>
  </method>
  <method name="GetProperty">
    <arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/>
  </method>
  <method name="Event">
    <arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/><arg type="u" direction="in"/>
  </method>
  <method name="EventGroup">
    <arg type="a(isvu)" direction="in"/><arg type="ai" direction="out"/>
  </method>
  <method name="AboutToShow"><arg type="i" direction="in"/><arg type="b" direction="out"/></method>
  <method name="AboutToShowGroup">
    <arg type="ai" direction="in"/><arg type="ai" direction="out"/><arg type="ai" direction="out"/>
  </method>
  <signal name="LayoutUpdated"><arg type="u"/><arg type="i"/></signal>
  <signal name="ItemsPropertiesUpdated"><arg type="a(ia{sv})"/><arg type="a(ias)"/></signal>
</interface></node>`;

export class Tray {
    constructor(iconName, activate, onAvailability, onError) {
        this.iconName = iconName;
        this.activate = activate;
        this.onAvailability = onAvailability;
        this.onError = onError;
        this.entries = new Map();
        this.ids = new Map();
        this.nextId = 1;
        this.revision = 0;
        this.signature = '';
        this.ready = false;
        this.registered = false;
        this.running = false;
        this.generation = 0;
        this.hostRequest = 0;
    }

    start() {
        if (this.running)
            return;
        const address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null);
        this.connection = Gio.DBusConnection.new_for_address_sync(address,
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
        this.connection.set_exit_on_close(false);
        this.connection.connect('closed', () => {
            if (this.running) {
                this.generation++;
                this.registered = false;
                this.setReady(false);
                this.onError('The tray connection closed. Turn tray mode off and on to reconnect.');
            }
        });
        const tray = this;
        this.item = Gio.DBusExportedObject.wrapJSObject(itemXml, {
            get Category() { return 'ApplicationStatus'; },
            get Id() { return 'io.github.Slackwise.LinuxWoWLauncher'; },
            get Title() { return 'Linux WoW Launcher'; },
            get Status() { return 'Active'; },
            get WindowId() { return 0; },
            get IconName() { return tray.iconName; },
            get IconPixmap() { return []; },
            get OverlayIconName() { return ''; },
            get OverlayIconPixmap() { return []; },
            get AttentionIconName() { return ''; },
            get AttentionIconPixmap() { return []; },
            get AttentionMovieName() { return ''; },
            get ToolTip() { return [tray.iconName, [], 'Linux WoW Launcher', 'Games and updates']; },
            get ItemIsMenu() { return false; },
            get Menu() { return MENU_PATH; },
            Activate() { tray.activate(); },
            SecondaryActivate() { tray.activate(); },
            ContextMenu() { tray.activate(); },
            Scroll() {},
        });
        this.menu = Gio.DBusExportedObject.wrapJSObject(menuXml, {
            get Version() { return 4; },
            get TextDirection() { return 'ltr'; },
            get Status() { return 'normal'; },
            get IconThemePath() { return []; },
            GetLayout(parent, depth, names) { return [tray.revision, tray.layout(parent, depth, names)]; },
            GetGroupProperties(ids, names) {
                return ids.filter(id => tray.entries.has(id)).map(id => [id, tray.properties(tray.entries.get(id), names)]);
            },
            GetProperty(id, name) {
                const properties = tray.properties(tray.entry(id), []);
                if (!properties[name])
                    throw new Error(`Unknown menu property: ${name}`);
                return properties[name];
            },
            Event(id, event) { tray.event(id, event); },
            EventGroup(events) {
                const errors = [];
                for (const [id, event] of events) {
                    if (!tray.entries.has(id))
                        errors.push(id);
                    else
                        tray.event(id, event);
                }
                return errors;
            },
            AboutToShow() { return false; },
            AboutToShowGroup() { return [[], []]; },
        });
        try {
            this.item.export(this.connection, ITEM_PATH);
            this.menu.export(this.connection, MENU_PATH);
            this.running = true;
            this.subscription = this.connection.signal_subscribe(WATCHER, WATCHER, null,
                '/StatusNotifierWatcher', null, Gio.DBusSignalFlags.NONE, () => this.checkHost());
            this.watch = Gio.bus_watch_name_on_connection(this.connection, WATCHER, Gio.BusNameWatcherFlags.NONE,
                () => this.register(), () => {
                    if (!this.running)
                        return;
                    this.generation++;
                    this.registered = false;
                    this.setReady(false, true);
                });
        } catch (error) {
            this.stop();
            throw error;
        }
    }

    register() {
        if (!this.running)
            return;
        const generation = ++this.generation;
        this.connection.call(WATCHER, '/StatusNotifierWatcher', WATCHER, 'RegisterStatusNotifierItem',
            new GLib.Variant('(s)', [this.connection.get_unique_name()]), null,
            Gio.DBusCallFlags.NONE, 5000, null, (connection, result) => {
                if (!this.running || generation !== this.generation)
                    return;
                try {
                    connection.call_finish(result);
                    this.registered = true;
                    this.checkHost();
                } catch (error) {
                    this.setReady(false);
                    this.onError(`Could not register the tray icon: ${error.message}`);
                }
            });
    }

    checkHost() {
        if (!this.running || !this.registered)
            return;
        const generation = this.generation;
        const request = ++this.hostRequest;
        this.connection.call(WATCHER, '/StatusNotifierWatcher', 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [WATCHER, 'IsStatusNotifierHostRegistered']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 5000, null, (connection, result) => {
                if (!this.running || !this.registered || generation !== this.generation || request !== this.hostRequest)
                    return;
                try {
                    const [value] = connection.call_finish(result).deep_unpack();
                    this.setReady(value.deep_unpack() === true, true);
                } catch (error) {
                    this.setReady(false);
                    this.onError(`Could not check the tray host: ${error.message}`);
                }
            });
    }

    setReady(ready, force = false) {
        if (this.ready !== ready || force) {
            this.ready = ready;
            this.onAvailability(ready);
        }
    }

    setMenu(items) {
        const entries = new Map();
        const build = (item, key) => {
            let id = this.ids.get(key);
            if (!id) {
                id = this.nextId++;
                this.ids.set(key, id);
            }
            const entry = {...item, id, children: (item.children ?? []).map(child => build(child, `${key}/${child.key}`))};
            entries.set(id, entry);
            return entry;
        };
        const root = {id: 0, children: items.map(item => build(item, item.key))};
        entries.set(0, root);
        this.entries = entries;
        const signature = JSON.stringify([...entries.values()].map(({id, label, enabled, children}) =>
            [id, label, enabled, children.map(child => child.id)]));
        if (signature !== this.signature) {
            this.signature = signature;
            this.revision++;
            if (this.running)
                this.menu.emit_signal('LayoutUpdated', new GLib.Variant('(ui)', [this.revision, 0]));
        }
    }

    entry(id) {
        const entry = this.entries.get(id);
        if (!entry)
            throw new Error(`Unknown tray menu item: ${id}`);
        return entry;
    }

    properties(entry, names) {
        const props = {};
        if (entry.id !== 0) {
            props.label = new GLib.Variant('s', entry.label);
            props.enabled = new GLib.Variant('b', entry.enabled !== false);
            props.visible = new GLib.Variant('b', true);
        }
        if (entry.children.length)
            props['children-display'] = new GLib.Variant('s', 'submenu');
        return names.length ? Object.fromEntries(Object.entries(props).filter(([name]) => names.includes(name))) : props;
    }

    layout(id, depth, names) {
        const entry = this.entry(id);
        const children = depth === 0 ? [] : entry.children.map(child =>
            new GLib.Variant('(ia{sv}av)', this.layout(child.id, depth < 0 ? -1 : depth - 1, names)));
        return [entry.id, this.properties(entry, names), children];
    }

    event(id, event) {
        const entry = this.entry(id);
        if (event === 'clicked' && entry.enabled !== false && entry.action) {
            try {
                entry.action();
            } catch (error) {
                this.onError(`Tray action failed: ${error.message}`);
            }
        }
    }

    stop() {
        this.running = false;
        this.registered = false;
        this.setReady(false);
        if (this.watch)
            Gio.bus_unwatch_name(this.watch);
        if (this.subscription)
            this.connection.signal_unsubscribe(this.subscription);
        this.watch = 0;
        this.subscription = 0;
        this.item?.unexport();
        this.menu?.unexport();
        if (this.connection && !this.connection.is_closed())
            this.connection.close_sync(null);
        this.connection = null;
    }
}
