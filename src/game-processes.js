import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const path = (...parts) => GLib.build_filenamev(parts);
const vanished = error => typeof error.matches === 'function' &&
    (error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND) ||
        error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_DIRECTORY));

export function identity(filename) {
    const info = Gio.File.new_for_path(filename).query_info('unix::device,unix::inode', Gio.FileQueryInfoFlags.NONE, null);
    return `${info.get_attribute_as_string('unix::device')}:${info.get_attribute_as_string('unix::inode')}`;
}

function contents(filename) {
    const [, bytes] = Gio.File.new_for_path(filename).load_contents(null);
    return new TextDecoder().decode(bytes);
}

export class GameProcesses {
    constructor(proc = '/proc') {
        this.proc = proc;
        this.uid = Gio.Credentials.new().get_unix_user();
    }

    inspect(pid, names) {
        if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647)
            throw new Error('Invalid game process ID.');
        const folder = path(this.proc, String(pid));
        try {
            const info = Gio.File.new_for_path(folder).query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_attribute_uint32('unix::uid') !== this.uid)
                return null;
            const command = contents(path(folder, 'cmdline')).split('\0')[0];
            const name = GLib.path_get_basename(command.replace(/\\/g, '/')).toLowerCase();
            if (!names.has(name))
                return null;
            let executable;
            const windows = command.match(/^([a-z]):[\\/](.*)$/i);
            if (windows) {
                const prefix = contents(path(folder, 'environ')).split('\0')
                    .find(entry => entry.startsWith('WINEPREFIX='))?.slice('WINEPREFIX='.length);
                executable = prefix ?
                    path(prefix, 'dosdevices', `${windows[1].toLowerCase()}:`, windows[2].replace(/\\/g, '/')) :
                    path(folder, 'cwd', name);
            } else {
                executable = GLib.path_is_absolute(command) ? command : path(folder, 'cwd', command);
            }
            const directory = identity(GLib.path_get_dirname(executable));
            const stat = contents(path(folder, 'stat'));
            const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
            const startTime = fields[19];
            if (!/^\d+$/.test(startTime))
                throw new Error(`Could not read the start time of game process ${pid}.`);
            if (fields[0] === 'Z')
                return null;
            return {pid, name, directory, startTime};
        } catch (error) {
            if (vanished(error))
                return null;
            throw error;
        }
    }

    scan(executables) {
        const games = [...executables].map(([kind, executable]) => ({
            kind, executable,
            name: GLib.path_get_basename(executable).toLowerCase(),
            directory: identity(GLib.path_get_dirname(executable)),
        }));
        const result = new Map();
        if (!games.length)
            return result;
        const names = new Set(games.map(game => game.name));
        const enumerator = Gio.File.new_for_path(this.proc).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            let info;
            while ((info = enumerator.next_file(null))) {
                const name = info.get_name();
                if (!/^[1-9]\d*$/.test(name))
                    continue;
                const process = this.inspect(Number(name), names);
                if (!process)
                    continue;
                for (const game of games.filter(game => game.name === process.name && game.directory === process.directory)) {
                    const entries = result.get(game.kind) ?? [];
                    entries.push({...process, executable: game.executable});
                    result.set(game.kind, entries);
                }
            }
        } finally {
            enumerator.close(null);
        }
        return result;
    }

    inspectAppImage(pid, appIdentity, names) {
        if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647)
            throw new Error('Invalid process ID.');
        const folder = path(this.proc, String(pid));
        try {
            const info = Gio.File.new_for_path(folder).query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_attribute_uint32('unix::uid') !== this.uid)
                return null;
            const command = contents(path(folder, 'cmdline')).split('\0')[0];
            const name = GLib.path_get_basename(command).toLowerCase();
            if (!names.has(name))
                return null;
            const image = contents(path(folder, 'environ')).split('\0')
                .find(entry => entry.startsWith('APPIMAGE='))?.slice('APPIMAGE='.length);
            if (!image || !GLib.path_is_absolute(image) || identity(image) !== appIdentity)
                return null;
            const stat = contents(path(folder, 'stat'));
            const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
            if (!/^\d+$/.test(fields[19]))
                throw new Error(`Could not read the start time of process ${pid}.`);
            return fields[0] === 'Z' ? null : {pid, startTime: fields[19]};
        } catch (error) {
            if (vanished(error))
                return null;
            throw error;
        }
    }

    scanAppImage(executable, names) {
        const appIdentity = identity(executable);
        const processes = [];
        const enumerator = Gio.File.new_for_path(this.proc).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            let info;
            while ((info = enumerator.next_file(null))) {
                const name = info.get_name();
                if (!/^[1-9]\d*$/.test(name))
                    continue;
                const process = this.inspectAppImage(Number(name), appIdentity, names);
                if (process)
                    processes.push(process);
            }
        } finally {
            enumerator.close(null);
        }
        return processes;
    }

    async stopAppImage(executable, names, processes, run) {
        const appIdentity = identity(executable);
        let stopped = 0;
        for (const process of processes) {
            const current = this.inspectAppImage(process.pid, appIdentity, names);
            if (!current || current.startTime !== process.startTime)
                continue;
            await run(['kill', '-KILL', String(process.pid)]);
            stopped++;
        }
        return stopped;
    }

    inspectPrefix(pid, prefixIdentity, names = null, roots = null) {
        if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647)
            throw new Error('Invalid process ID.');
        const folder = path(this.proc, String(pid));
        try {
            const owner = Gio.File.new_for_path(folder)
                .query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::uid');
            if (owner !== this.uid)
                return null;
            const command = contents(path(folder, 'cmdline')).split('\0')[0];
            const name = GLib.path_get_basename(command.replace(/\\/g, '/')).toLowerCase() || 'unknown process';
            if (names && !names.has(name))
                return null;
            const environment = contents(path(folder, 'environ')).split('\0');
            const processPrefix = environment.find(entry => entry.startsWith('WINEPREFIX='))
                ?.slice('WINEPREFIX='.length);
            if (!processPrefix || identity(processPrefix) !== prefixIdentity)
                return null;
            if (roots) {
                const root = roots.get(name);
                if (!root)
                    return null;
                const rootIdentity = identity(root);
                const windows = command.match(/^([a-z]):[\\/](.*)$/i);
                const executable = windows ?
                    path(processPrefix, 'dosdevices', `${windows[1].toLowerCase()}:`, windows[2].replace(/\\/g, '/')) :
                    GLib.path_is_absolute(command) ? command : path(folder, 'cwd', command);
                let directory = GLib.path_get_dirname(executable);
                let inside = false;
                while (true) {
                    if (identity(directory) === rootIdentity) {
                        inside = true;
                        break;
                    }
                    const parent = GLib.path_get_dirname(directory);
                    if (parent === directory)
                        break;
                    directory = parent;
                }
                if (!inside)
                    return null;
            }
            const stat = contents(path(folder, 'stat'));
            const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
            if (!/^\d+$/.test(fields[19]))
                throw new Error(`Could not read the start time of process ${pid}.`);
            if (fields[0] === 'Z')
                return null;
            return {pid, name, startTime: fields[19]};
        } catch (error) {
            if (vanished(error))
                return null;
            throw error;
        }
    }

    scanPrefix(prefix, names = null, roots = null) {
        const prefixIdentity = identity(prefix);
        const processes = [];
        const enumerator = Gio.File.new_for_path(this.proc).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            let info;
            while ((info = enumerator.next_file(null))) {
                const name = info.get_name();
                if (!/^[1-9]\d*$/.test(name))
                    continue;
                const process = this.inspectPrefix(Number(name), prefixIdentity, names, roots);
                if (process)
                    processes.push(process);
            }
        } finally {
            enumerator.close(null);
        }
        return processes;
    }

    async stopPrefix(prefix, names, processes, run, roots = null) {
        const prefixIdentity = identity(prefix);
        let stopped = 0;
        for (const process of processes) {
            const current = this.inspectPrefix(process.pid, prefixIdentity, names, roots);
            if (!current || current.startTime !== process.startTime || current.name !== process.name)
                continue;
            await run(['kill', '-KILL', String(process.pid)]);
            stopped++;
        }
        return stopped;
    }

    async stop(executable, processes, run) {
        const name = GLib.path_get_basename(executable).toLowerCase();
        const directory = identity(GLib.path_get_dirname(executable));
        let stopped = 0;
        for (const process of processes) {
            const current = this.inspect(process.pid, new Set([name]));
            if (!current || current.startTime !== process.startTime || current.directory !== directory)
                continue;
            await run(['kill', '-KILL', String(process.pid)]);
            stopped++;
        }
        return stopped;
    }
}
