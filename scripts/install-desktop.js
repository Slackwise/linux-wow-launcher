import GLib from 'gi://GLib';
import {installLauncherDesktop} from '../src/core.js';

installLauncherDesktop(GLib.getenv('LWL_DESKTOP_BIN'));
