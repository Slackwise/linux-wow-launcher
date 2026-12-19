import Gio from 'gi://Gio';
import {distroById} from './distros/index.js';

export function notificationPreview(scenario) {
    const proton = {
        installedVersion: 'preview-old', latestVersion: 'preview-new', updateAvailable: true,
        release: {tag_name: 'preview-new'},
    };
    const driver = {hardware: false, message: 'PREVIEW: No NVIDIA update.', plan: null};
    if (scenario === 'proton')
        return {proton, driver};
    if (scenario === 'up-to-date')
        return {proton: {...proton, installedVersion: 'preview-new', updateAvailable: false}, driver};
    if (scenario === 'errors')
        return {protonError: 'Simulated offline release check.', driverError: 'Simulated package metadata failure.'};
    const distro = distroById(scenario);
    if (!distro)
        throw new Error('Unknown notification preview scenario.');
    return {proton, driver: distro.previewDriverUpdate()};
}

export function publishUpdateNotifications(app, proton, driver, notified, preview = false) {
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
    if (proton) {
        if (proton.updateAvailable) {
            publish('proton-update', proton.latestVersion, 'Proton-CachyOS update available',
                `${proton.latestVersion} is available. Open Linux WoW Launcher for details.`,
                'app.show-proton-updates');
        } else {
            withdraw('proton-update');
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
