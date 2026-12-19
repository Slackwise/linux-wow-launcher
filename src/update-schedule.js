import GLib from 'gi://GLib';
import {readJson, writeJson} from './core.js';

const timezone = GLib.TimeZone.new_identifier('America/Los_Angeles');
if (!timezone)
    throw new Error('Pacific time zone data is unavailable.');

export async function runUpdateChecks(first, others) {
    await first();
    await Promise.all(others.map(check => check()));
}

export function latestScheduledDate(now = GLib.DateTime.new_now(timezone)) {
    const pacific = now.to_timezone(timezone);
    return (pacific.get_hour() < 9 ? pacific.add_days(-1) : pacific).format('%F');
}

export class UpdateSchedule {
    constructor(filename = GLib.build_filenamev([GLib.get_user_config_dir(), 'linux-wow-launcher', 'update-schedule.json'])) {
        this.filename = filename;
    }

    claim(now = GLib.DateTime.new_now(timezone), force = false) {
        const due = latestScheduledDate(now);
        const today = now.to_timezone(timezone).format('%F');
        const state = readJson(this.filename);
        if (state.lastCheckDate !== undefined &&
            (typeof state.lastCheckDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.lastCheckDate)))
            throw new Error('Invalid update schedule state.');
        if (!force && state.lastCheckDate >= due)
            return false;
        writeJson(this.filename, {lastCheckDate: today});
        return true;
    }
}
