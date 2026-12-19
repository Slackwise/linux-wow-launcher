const decoder = new TextDecoder('utf-8', {fatal: true});
const MAX_DATABASE_SIZE = 8 * 1024 * 1024;

function readVarint(bytes, offset) {
    let value = 0n;
    for (let index = 0; index < 10; index++) {
        if (offset >= bytes.length)
            throw new Error('Truncated Battle.net product database.');
        const byte = bytes[offset++];
        if (index === 9 && byte > 1)
            throw new Error('Invalid Battle.net product database integer.');
        value |= BigInt(byte & 0x7f) << BigInt(index * 7);
        if (!(byte & 0x80)) {
            if (value > BigInt(Number.MAX_SAFE_INTEGER))
                throw new Error('Battle.net product database value is too large.');
            return [Number(value), offset];
        }
    }
    throw new Error('Invalid Battle.net product database integer.');
}

function parseFields(bytes) {
    if (bytes.length > MAX_DATABASE_SIZE)
        throw new Error('Battle.net product database is unexpectedly large.');
    const fields = [];
    let offset = 0;
    while (offset < bytes.length) {
        const start = offset;
        const [tag, afterTag] = readVarint(bytes, offset);
        offset = afterTag;
        const number = Math.floor(tag / 8);
        const wire = tag & 7;
        if (!number)
            throw new Error('Invalid Battle.net product database field.');
        let payload = null;
        if (wire === 0) {
            [, offset] = readVarint(bytes, offset);
        } else if (wire === 1) {
            offset += 8;
        } else if (wire === 2) {
            const [length, afterLength] = readVarint(bytes, offset);
            offset = afterLength;
            if (length > bytes.length - offset)
                throw new Error('Truncated Battle.net product database field.');
            payload = bytes.slice(offset, offset + length);
            offset += length;
        } else if (wire === 5) {
            offset += 4;
        } else {
            throw new Error('Unsupported Battle.net product database field.');
        }
        if (offset > bytes.length)
            throw new Error('Truncated Battle.net product database field.');
        fields.push({number, wire, payload, raw: bytes.slice(start, offset)});
    }
    return fields;
}

function encodeVarint(value) {
    const bytes = [];
    while (value > 0x7f) {
        bytes.push((value & 0x7f) | 0x80);
        value = Math.floor(value / 128);
    }
    bytes.push(value);
    return new Uint8Array(bytes);
}

function encodeBytesField(number, payload) {
    const tag = encodeVarint(number * 8 + 2);
    const length = encodeVarint(payload.length);
    const bytes = new Uint8Array(tag.length + length.length + payload.length);
    bytes.set(tag);
    bytes.set(length, tag.length);
    bytes.set(payload, tag.length + length.length);
    return bytes;
}

function concatBytes(chunks) {
    const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

function uniqueField(fields, number, wire, label) {
    const matches = fields.filter(field => field.number === number && field.wire === wire);
    if (matches.length !== 1)
        throw new Error(`Invalid ${label} in Battle.net product database.`);
    return matches[0];
}

function stringValue(fields, number, label) {
    return decoder.decode(uniqueField(fields, number, 2, label).payload);
}

function productInfo(payload) {
    const fields = parseFields(payload);
    const uid = stringValue(fields, 1, 'product record');
    const product = stringValue(fields, 2, 'product record');
    const settings = parseFields(uniqueField(fields, 3, 2, 'product settings').payload);
    const installPath = stringValue(settings, 1, 'install path');
    const subfolder = stringValue(settings, 13, 'product subfolder');
    const family = stringValue(fields, 6, 'product family');
    if (!installPath || !/^_[a-z0-9][a-z0-9_]*_$/i.test(subfolder))
        throw new Error('Invalid WoW install location in Battle.net product database.');
    return {uid, product, installPath, subfolder, family};
}

function productCode(payload) {
    return stringValue(parseFields(payload), 2, 'product record');
}

function withInstallPath(payload, installPath) {
    const fields = parseFields(payload);
    const settingsField = uniqueField(fields, 3, 2, 'product settings');
    const settings = parseFields(settingsField.payload);
    const pathField = uniqueField(settings, 1, 2, 'install path');
    if (decoder.decode(pathField.payload) === installPath)
        return payload;
    const nextSettings = concatBytes(settings.map(field => field === pathField ?
        encodeBytesField(1, new TextEncoder().encode(installPath)) : field.raw));
    return concatBytes(fields.map(field => field === settingsField ?
        encodeBytesField(3, nextSettings) : field.raw));
}

export function mergeBattleNetProductDatabases(agentBytes, gameBytes, editionFolders, installPath) {
    const agentFields = parseFields(agentBytes);
    const gameFields = parseFields(gameBytes);
    const selectedFolders = new Set([...editionFolders].map(folder => folder.toLowerCase()));
    const candidates = new Map();
    for (const field of gameFields) {
        if (field.number !== 1 || field.wire !== 2)
            continue;
        const info = productInfo(field.payload);
        if (info.family !== 'wow' || !selectedFolders.has(info.subfolder.toLowerCase()))
            continue;
        if (info.uid !== info.product)
            throw new Error(`Unexpected Battle.net product identity for ${info.subfolder}.`);
        if (candidates.has(info.product))
            throw new Error(`Duplicate ${info.product} records in the WoW install database.`);
        candidates.set(info.product, encodeBytesField(1, withInstallPath(field.payload, installPath)));
    }

    if (!candidates.size)
        return {bytes: agentBytes, changedProducts: []};

    const registryProducts = agentFields.filter(field => field.number === 1 && field.wire === 2)
        .map(field => productCode(field.payload));
    if (!registryProducts.some(code => code === 'agent' || code === 'bna'))
        throw new Error('Battle.net Agent database has no recognized Agent record; no changes were made.');

    const seen = new Set();
    const output = [];
    const additions = [];
    let lastProductIndex = -1;
    for (let index = 0; index < agentFields.length; index++) {
        const field = agentFields[index];
        if (field.number !== 1 || field.wire !== 2) {
            output.push(field.raw);
            continue;
        }
        lastProductIndex = index;
        const code = productCode(field.payload);
        const candidate = candidates.get(code);
        if (!candidate) {
            output.push(field.raw);
            continue;
        }
        if (seen.has(code))
            throw new Error(`Duplicate ${code} records in Battle.net's Agent database.`);
        seen.add(code);
        const original = encodeBytesField(1, field.payload);
        if (candidate.length === original.length && candidate.every((byte, index) => byte === original[index])) {
            output.push(field.raw);
        } else {
            output.push(candidate);
        }
    }

    for (const [product, candidate] of candidates) {
        if (!seen.has(product))
            additions.push(candidate);
    }
    if (additions.length) {
        if (lastProductIndex < 0) {
            output.push(...additions);
        } else {
            output.splice(lastProductIndex + 1, 0, ...additions);
        }
    }

    const bytes = concatBytes(output);
    const unchanged = bytes.length === agentBytes.length &&
        bytes.every((byte, index) => byte === agentBytes[index]);
    return {bytes: unchanged ? agentBytes : bytes, changedProducts: unchanged ? [] : [...candidates.keys()]};
}
