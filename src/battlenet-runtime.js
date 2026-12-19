export function missingRuntimePackages(installed, base, graphics) {
    const required = new Set(base);
    let foundGraphics = false;
    for (const [native, counterpart] of graphics) {
        if (installed.some(pkg => pkg.name === native)) {
            required.add(counterpart);
            foundGraphics = true;
        }
    }
    if (!foundGraphics)
        throw new Error('No supported packaged graphics driver detected. Install the matching 32-bit Vulkan driver using your distro tools, then retry Battle.net.');
    return [...required].filter(name => !installed.some(pkg => pkg.name === name));
}

export function validateAptRuntimePlan(output) {
    if (/^Remv /m.test(output) || /^Inst \S+ \[/m.test(output))
        throw new Error('Battle.net runtime setup would remove or upgrade existing packages. Update the system using your distro tools, then retry.');
    if (!/^0 upgraded, \d+ newly installed, 0 to remove/m.test(output))
        throw new Error('Could not verify a safe APT runtime installation plan.');
}
