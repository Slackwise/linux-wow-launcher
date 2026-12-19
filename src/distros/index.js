import GLib from 'gi://GLib';
import {ubuntu} from './ubuntu.js';
import {arch} from './arch.js';
import {fedora} from './fedora.js';

const distros = [ubuntu, arch, fedora];

export function distroById(id) {
    return distros.find(distro => distro.id === id || distro.matches({id, like: []})) ?? null;
}

export function detectDistro() {
    const [, bytes] = GLib.file_get_contents('/etc/os-release');
    const text = new TextDecoder().decode(bytes);
    const id = text.match(/^ID=["']?([^"'\n]+)["']?$/m)?.[1] ?? '';
    const like = text.match(/^ID_LIKE=["']?([^"'\n]+)["']?$/m)?.[1]?.split(/\s+/) ?? [];
    return distros.find(distro => distro.matches({id, like})) ?? null;
}
