import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {readVersion} from './self-update.js';

const path = (...parts) => GLib.build_filenamev(parts);
export const logDirectory = () => path(GLib.get_user_data_dir(), 'linux-wow-launcher', 'logs');

export function readLog(filename, limit = 128 * 1024) {
    const file = Gio.File.new_for_path(filename);
    const info = file.query_info('standard::size,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() !== Gio.FileType.REGULAR)
        throw new Error(`Not a regular log file: ${filename}`);
    const stream = file.read(null);
    try {
        const offset = Math.max(0, info.get_size() - limit);
        if (offset)
            stream.seek(offset, GLib.SeekType.SET, null);
        return `${offset ? '[Earlier log output omitted]\n' : ''}${new TextDecoder().decode(stream.read_bytes(limit, null).get_data())}`;
    } finally {
        stream.close(null);
    }
}

export function appendLauncherLog(message) {
    const folder = logDirectory();
    GLib.mkdir_with_parents(folder, 0o700);
    const file = Gio.File.new_for_path(path(folder, 'launcher.log'));
    if (file.query_exists(null) && file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size() > 1024 * 1024)
        file.move(Gio.File.new_for_path(path(folder, 'launcher-previous.log')), Gio.FileCopyFlags.OVERWRITE, null, null);
    const stream = file.append_to(Gio.FileCreateFlags.PRIVATE, null);
    try {
        stream.write_all(new TextEncoder().encode(`${new Date().toISOString()} ${message}\n`), null);
    } finally {
        stream.close(null);
    }
}

export function launchLogFile() {
    GLib.mkdir_with_parents(logDirectory(), 0o700);
    return path(logDirectory(), `launch-${GLib.get_real_time()}-${GLib.uuid_string_random()}.log`);
}

function recentLogs(folder, maximum) {
    const file = Gio.File.new_for_path(folder);
    if (!file.query_exists(null))
        return [];
    if (file.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_file_type() !== Gio.FileType.DIRECTORY)
        throw new Error(`Not a regular log directory: ${folder}`);
    const enumerator = file.enumerate_children('standard::name,standard::type,time::modified',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    const logs = [];
    try {
        let info;
        while ((info = enumerator.next_file(null))) {
            if (info.get_file_type() === Gio.FileType.REGULAR && info.get_name().endsWith('.log'))
                logs.push({filename: path(folder, info.get_name()), modified: info.get_attribute_uint64('time::modified')});
        }
    } finally {
        enumerator.close(null);
    }
    return logs.sort((a, b) => b.modified - a.modified).slice(0, maximum).map(log => log.filename);
}

export function redactReport(text) {
    return text.replaceAll(GLib.get_home_dir(), '~')
        .replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
        .replace(/\b((?:access[_-]?token|refresh[_-]?token|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

export async function exportDiagnostics(launcher) {
    const source = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent();
    const logs = recentLogs(logDirectory(), 8);
    for (const name of ['Archon App', 'Archon']) {
        let folder = launcher.prefix;
        let available = true;
        for (const part of ['drive_c', 'users', 'steamuser', 'AppData', 'Roaming', name, 'logs']) {
            folder = path(folder, part);
            const file = Gio.File.new_for_path(folder);
            if (!file.query_exists(null)) {
                available = false;
                break;
            }
            if (file.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_file_type() !== Gio.FileType.DIRECTORY)
                throw new Error(`Not a regular application log directory: ${folder}`);
        }
        if (available)
            logs.push(...recentLogs(folder, 2));
    }
    const details = [
        'Linux WoW Launcher diagnostic report',
        `Collected: ${new Date().toISOString()}`,
        `Launcher: ${readVersion(source.get_child('VERSION').get_path()) ?? 'unversioned'}`,
        `System: ${(await launcher.run(['uname', '-srmo'])).trim()}`,
        `GJS: ${(await launcher.run(['gjs', '--version'])).trim()}`,
        `Desktop: ${GLib.getenv('XDG_CURRENT_DESKTOP') ?? 'unknown'}`,
        `Session: ${GLib.getenv('XDG_SESSION_TYPE') ?? 'unknown'}`,
        `Proton: ${launcher.proton.version ?? 'not installed'}`,
        `Prefix: ${launcher.prefix}`,
        '\nDistro:\n' + new TextDecoder().decode(GLib.file_get_contents('/etc/os-release')[1]),
        '\nReview before sharing: logs may contain private information. No settings, registry, environment dump, or game files are included.',
    ];
    for (const filename of logs)
        details.push(`\n--- ${filename} ---\n${readLog(filename)}`);
    const downloads = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ?? path(GLib.get_home_dir(), 'Downloads');
    GLib.mkdir_with_parents(downloads, 0o700);
    const filename = path(downloads, `linux-wow-launcher-report-${GLib.get_real_time()}.txt`);
    const stream = Gio.File.new_for_path(filename).create(Gio.FileCreateFlags.PRIVATE, null);
    try {
        stream.write_all(new TextEncoder().encode(redactReport(details.join('\n')) + '\n'), null);
    } finally {
        stream.close(null);
    }
    return {filename, downloads};
}
