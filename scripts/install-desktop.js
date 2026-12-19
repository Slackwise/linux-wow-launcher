import GLib from 'gi://GLib';
import {installLauncherDesktop} from '../src/core.js';

const bin = GLib.getenv('LWL_DESKTOP_BIN');
installLauncherDesktop(bin);
