import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

const MAX_ICON_BYTES = 16 * 1024 * 1024;

export function decodeWindowsIcon(bytes) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 6 || data.getUint16(0, true) !== 0 || data.getUint16(2, true) !== 1)
        throw new Error('Invalid Windows icon.');
    const count = data.getUint16(4, true);
    if (!count || count > 256 || bytes.length < 6 + count * 16)
        throw new Error('Invalid Windows icon directory.');
    const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let png = null;
    let largest = 0;
    for (let i = 0; i < count; i++) {
        const entry = 6 + i * 16;
        const length = data.getUint32(entry + 8, true);
        const offset = data.getUint32(entry + 12, true);
        if (offset < 6 + count * 16 || offset + length > bytes.length)
            throw new Error('Invalid Windows icon bounds.');
        const area = (bytes[entry] || 256) * (bytes[entry + 1] || 256);
        if (length >= pngSignature.length && area > largest &&
            pngSignature.every((byte, index) => bytes[offset + index] === byte)) {
            png = bytes.subarray(offset, offset + length);
            largest = area;
        }
    }
    const loader = GdkPixbuf.PixbufLoader.new_with_type(png ? 'png' : 'ico');
    loader.write(png ?? bytes);
    loader.close();
    const pixbuf = loader.get_pixbuf();
    if (!pixbuf)
        throw new Error('Windows icon could not be decoded');
    return pixbuf;
}

export function extractWindowsIcon(filename) {
    const file = Gio.File.new_for_path(filename);
    const size = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
    const stream = file.read(null);
    const read = (offset, length) => {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
            offset < 0 || length < 0 || offset + length > size || length > MAX_ICON_BYTES)
            throw new Error('Invalid executable resource bounds.');
        stream.seek(offset, GLib.SeekType.SET, null);
        const parts = [];
        let remaining = length;
        while (remaining) {
            const bytes = stream.read_bytes(remaining, null).get_data();
            if (!bytes.length)
                throw new Error('Unexpected end of executable.');
            parts.push(bytes);
            remaining -= bytes.length;
        }
        const result = new Uint8Array(length);
        let position = 0;
        for (const part of parts) {
            result.set(part, position);
            position += part.length;
        }
        return result;
    };
    const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    try {
        if (size < 64)
            return null;
        const dos = view(read(0, 64));
        if (dos.getUint16(0, true) !== 0x5a4d)
            return null;
        const peOffset = dos.getUint32(60, true);
        const header = view(read(peOffset, 24));
        if (header.getUint32(0, true) !== 0x4550)
            throw new Error('Invalid PE signature.');
        const sectionCount = header.getUint16(6, true);
        const optionalSize = header.getUint16(20, true);
        if (!sectionCount || sectionCount > 96 || optionalSize < 112)
            throw new Error('Invalid PE header.');
        const optional = view(read(peOffset + 24, optionalSize));
        const magic = optional.getUint16(0, true);
        const directoryOffset = magic === 0x10b ? 96 : magic === 0x20b ? 112 : 0;
        if (!directoryOffset || optionalSize < directoryOffset + 24)
            throw new Error('Unsupported PE optional header.');
        if (optional.getUint32(directoryOffset - 4, true) < 3)
            return null;
        const resourceRva = optional.getUint32(directoryOffset + 16, true);
        const resourceSize = optional.getUint32(directoryOffset + 20, true);
        if (!resourceRva || !resourceSize)
            return null;
        const sections = view(read(peOffset + 24 + optionalSize, sectionCount * 40));
        const offsetFor = (rva, length) => {
            for (let i = 0; i < sectionCount; i++) {
                const start = i * 40;
                const address = sections.getUint32(start + 12, true);
                const rawSize = sections.getUint32(start + 16, true);
                const rawOffset = sections.getUint32(start + 20, true);
                if (rva >= address && rva - address <= rawSize && length <= rawSize - (rva - address))
                    return rawOffset + rva - address;
            }
            throw new Error('Executable resource is outside its sections.');
        };
        const resourceRead = (relative, length) => {
            if (relative < 0 || relative + length > resourceSize)
                throw new Error('Invalid resource directory bounds.');
            return read(offsetFor(resourceRva + relative, length), length);
        };
        const entries = relative => {
            const dir = view(resourceRead(relative, 16));
            const count = dir.getUint16(12, true) + dir.getUint16(14, true);
            if (count > 4096)
                throw new Error('Too many executable resources.');
            const list = view(resourceRead(relative + 16, count * 8));
            return Array.from({length: count}, (_, i) => ({
                id: list.getUint32(i * 8, true),
                target: list.getUint32(i * 8 + 4, true),
            }));
        };
        const directory = entry => {
            if (!(entry.target & 0x80000000))
                throw new Error('Invalid resource directory entry.');
            return entries(entry.target & 0x7fffffff);
        };
        const contents = entry => {
            if (entry.target & 0x80000000)
                throw new Error('Invalid resource data entry.');
            const data = view(resourceRead(entry.target, 16));
            return read(offsetFor(data.getUint32(0, true), data.getUint32(4, true)), data.getUint32(4, true));
        };
        const types = entries(0);
        const iconType = types.find(entry => entry.id === 3);
        const groupType = types.find(entry => entry.id === 14);
        if (!iconType || !groupType)
            return null;
        const icons = directory(iconType);
        for (const group of directory(groupType)) {
            const languages = directory(group);
            if (!languages.length)
                continue;
            const groupBytes = contents(languages[0]);
            const groupView = view(groupBytes);
            if (groupBytes.length < 6 || groupView.getUint16(0, true) !== 0 || groupView.getUint16(2, true) !== 1)
                throw new Error('Invalid icon group.');
            const count = groupView.getUint16(4, true);
            if (!count || count > 256 || groupBytes.length < 6 + count * 14)
                throw new Error('Invalid icon group size.');
            const images = [];
            let imageBytes = 0;
            for (let i = 0; i < count; i++) {
                const item = 6 + i * 14;
                const resource = icons.find(entry => entry.id === groupView.getUint16(item + 12, true));
                const language = resource && directory(resource)[0];
                if (language) {
                    const bytes = contents(language);
                    imageBytes += bytes.length;
                    if (imageBytes + 6 + count * 16 > MAX_ICON_BYTES)
                        throw new Error('Executable icon is too large.');
                    images.push({item, bytes});
                }
            }
            if (!images.length)
                continue;
            const total = 6 + images.length * 16 + imageBytes;
            const result = new Uint8Array(total);
            const output = view(result);
            output.setUint16(2, 1, true);
            output.setUint16(4, images.length, true);
            let offset = 6 + images.length * 16;
            images.forEach((image, i) => {
                const entry = 6 + i * 16;
                result.set(groupBytes.subarray(image.item, image.item + 8), entry);
                output.setUint32(entry + 8, image.bytes.length, true);
                output.setUint32(entry + 12, offset, true);
                result.set(image.bytes, offset);
                offset += image.bytes.length;
            });
            return result;
        }
        return null;
    } finally {
        stream.close(null);
    }
}
