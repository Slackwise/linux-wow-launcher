import Gio from 'gi://Gio';
import {distroById} from './distros/index.js';

export function notificationPreview(scenario) {
    const proton = {
        installedVersion: 'preview-old', latestVersion: 'preview-new', updateAvailable: true,
        release: {tag_name: 'preview-new'},
    };
    const driver = {hardware: false, message: 'PREVIEW: No NVIDIA update.', plan: null};
    const umu = {source: 'local', installedVersion: 'preview-new', latestVersion: 'preview-new', updateAvailable: false};
    const launcher = {installedVersion: 'preview-new', latestVersion: 'preview-new', updateAvailable: false};
    if (scenario === 'launcher')
        return {launcher: {...launcher, installedVersion: 'preview-old', updateAvailable: true},
            proton: {...proton, updateAvailable: false}, driver, umu};
    if (scenario === 'umu')
        return {launcher, proton: {...proton, updateAvailable: false}, driver,
            umu: {...umu, installedVersion: 'preview-old', updateAvailable: true, release: {tag_name: 'preview-new'}}};
    if (scenario === 'proton')
        return {launcher, proton, driver, umu};
    if (scenario === 'up-to-date')
        return {launcher, proton: {...proton, installedVersion: 'preview-new', updateAvailable: false}, driver, umu};
    if (scenario === 'errors')
        return {launcherError: 'Simulated launcher release check failure.', protonError: 'Simulated offline release check.', umuError: 'Simulated UMU release check failure.',
            driverError: 'Simulated package metadata failure.'};
    const distro = distroById(scenario);
    if (!distro)
        throw new Error('Unknown notification preview scenario.');
    return {launcher, proton, driver: distro.previewDriverUpdate(), umu};
}

export function publishUpdateNotifications(app, proton, driver, notified, preview = false, umu = null, launcher = null) {
    const prefix = preview ? 'PREVIEW: ' : '';
    const publish = (id, signature, title, body, action) => {
        if (notified.get(id) === signature)
            return;
        const notification = new Gio.Notification();
        notification.set_title(title);
        notification.set_body(`${prefix}${body}`);
        notification.set_default_action(action);
        app.send_notification(id, notification);
        notified.set(id, signature);
    };
    const withdraw = id => {
        if (notified.has(id)) {
            app.withdraw_notification(id);
            notified.delete(id);
        }
    };
    if (launcher) {
        if (launcher.updateAvailable)
            publish('launcher-update', launcher.latestVersion, 'Linux WoW Launcher update available',
                `${launcher.latestVersion} is available. Open Linux WoW Launcher for details.`, 'app.show-launcher-updates');
        else
            withdraw('launcher-update');
    }
    if (proton) {
        if (proton.updateAvailable) {
            publish('proton-update', proton.latestVersion, 'Proton-CachyOS update available',
                `${proton.latestVersion} is available. Open Linux WoW Launcher for details.`,
                'app.show-proton-updates');
        } else {
            withdraw('proton-update');
        }
    }
    if (umu) {
        if (umu.updateAvailable) {
            publish('umu-update', umu.latestVersion, 'UMU update available',
                `${umu.latestVersion} is available. Open Linux WoW Launcher for details.`,
                'app.show-umu-updates');
        } else {
            withdraw('umu-update');
        }
    }
    if (driver) {
        if (driver.updates?.length || driver.plan?.onlyUpgrade === false) {
            const signature = driver.updates?.map(pkg => `${pkg.name}:${pkg.candidate}`).sort().join(',') || driver.plan.packages.join(',');
            publish('nvidia-update', signature, 'NVIDIA driver update available',
                driver.plan ? 'Open Linux WoW Launcher to review and confirm the package update.' :
                    'Update using your distro system tools. Open Linux WoW Launcher for guidance.',
                'app.show-driver-updates');
        } else {
            withdraw('nvidia-update');
        }
    }
}
