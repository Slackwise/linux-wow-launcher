import GLib from 'gi://GLib';

export function authorization(launcher) {
    const pkexec = launcher.findProgram('pkexec');
    if (pkexec)
        return [pkexec];
    const sudo = launcher.findProgram('sudo');
    return sudo && GLib.getenv('SUDO_ASKPASS') ? [sudo, '-A'] : null;
}
