// Reads one file out of a ZIP archive on disk without loading the whole archive (utils/zipWriter.js archives and
// ordinary ones). Used to hand out the Excel workbook inside a school backup.
//
//   const entry = await readZipEntry('backup.zip', name => name.endsWith('.xlsx'));
//   // { name, data } | null; throws if the entry is encrypted, damaged or too large
//
// Reads the end-of-central-directory record, the central directory (names, sizes, offsets, CRCs), then only the
// chosen entry; checks its size and CRC after inflating. ZIP64 archives are not read (the writer never makes them).
const fs = require('node:fs/promises');
const zlib = require('node:zlib');

const MAX_ENTRY = 512 * 1024 * 1024;
const fail = (message, code) => Object.assign(new Error(message), { code });

async function readAt(handle, position, length) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead !== length) throw fail('The archive is shorter than its directory says', 'ZIP_DAMAGED');
    return buffer;
}

async function listEntries(handle, size) {
    const tailLength = Math.min(size, 22 + 0xFFFF);
    const tail = await readAt(handle, size - tailLength, tailLength);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) throw fail('Not a ZIP archive', 'ZIP_DAMAGED');
    const count = tail.readUInt16LE(end + 10);
    const dirSize = tail.readUInt32LE(end + 12);
    const dirOffset = tail.readUInt32LE(end + 16);
    if (dirOffset + dirSize > size) throw fail('The archive directory is outside the file', 'ZIP_DAMAGED');
    const dir = await readAt(handle, dirOffset, dirSize);
    const entries = [];
    for (let at = 0, i = 0; i < count; i++) {
        if (dir.readUInt32LE(at) !== 0x02014b50) throw fail('Damaged archive directory', 'ZIP_DAMAGED');
        const nameLength = dir.readUInt16LE(at + 28), extra = dir.readUInt16LE(at + 30), comment = dir.readUInt16LE(at + 32);
        entries.push({
            name: dir.toString((dir.readUInt16LE(at + 8) & 0x0800) ? 'utf8' : 'latin1', at + 46, at + 46 + nameLength),
            flags: dir.readUInt16LE(at + 8), method: dir.readUInt16LE(at + 10), crc: dir.readUInt32LE(at + 16),
            compressed: dir.readUInt32LE(at + 20), size: dir.readUInt32LE(at + 24), offset: dir.readUInt32LE(at + 42),
        });
        at += 46 + nameLength + extra + comment;
    }
    return entries;
}

async function readZipEntry(file, pick) {
    const handle = await fs.open(file, 'r');
    try {
        const { size } = await handle.stat();
        const entry = (await listEntries(handle, size)).find(e => pick(e.name));
        if (!entry) return null;
        if ((entry.flags & 1) || entry.method === 99) throw fail('This archive is password-protected', 'ZIP_ENCRYPTED');
        if (entry.size > MAX_ENTRY || entry.compressed > MAX_ENTRY) throw fail('The file in the archive is too large to hand out', 'ZIP_TOO_LARGE');
        const local = await readAt(handle, entry.offset, 30);
        if (local.readUInt32LE(0) !== 0x04034b50) throw fail('Damaged archive entry', 'ZIP_DAMAGED');
        const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        const raw = await readAt(handle, start, entry.compressed);
        if (entry.method !== 8 && entry.method !== 0) throw fail('Unsupported compression in the archive', 'ZIP_UNSUPPORTED');
        let data;
        try { data = entry.method === 8 ? zlib.inflateRawSync(raw) : raw; } catch { throw fail('The file in the archive is damaged', 'ZIP_DAMAGED'); }
        if (data.length !== entry.size || (zlib.crc32(data) >>> 0) !== entry.crc) throw fail('The file in the archive is damaged', 'ZIP_DAMAGED');
        return { name: entry.name, data };
    } finally {
        await handle.close();
    }
}

module.exports = { readZipEntry };
