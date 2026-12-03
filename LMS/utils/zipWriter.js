// A small streaming ZIP writer (deflate), so school exports need no extra package.
//
//   const zip = createZipWriter(fs.createWriteStream('out.zip'));
//   await zip.addBuffer('readme.txt', Buffer.from('…'));
//   await zip.addFile('files/photo.jpg', '/path/to/photo.jpg');
//   await zip.finish();
//
// Each entry is compressed as it streams; its CRC and sizes follow it in a data descriptor (general purpose bit 3),
// so nothing is held in memory. Names are UTF-8 (bit 11). Classic ZIP limits apply: under 65 535 entries and 4 GB in
// total; the writer stops with an error instead of producing a damaged archive.
//
// With { password }, every entry is encrypted with AES-256 in the WinZip AE-2 format (read by 7-Zip, WinRAR,
// PeaZip, macOS Archive Utility and most unzip tools, but not by the zip folder built into Windows Explorer).
// The old "ZipCrypto" password scheme Windows understands is not offered: it is broken. File names stay
// readable (the ZIP format does not encrypt them); the contents do not.
const crypto = require('node:crypto');
const fs = require('node:fs');
const zlib = require('node:zlib');
const { once } = require('node:events');

const LIMIT = 0xFFFFFFFF;
const MAX_ENTRIES = 0xFFFF;

function dosDateTime(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    return {
        time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
        date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
}

function safeName(name) {
    const n = String(name).replace(/\\/g, '/');
    if (!n || n.startsWith('/') || n.split('/').some(p => p === '..' || p === '') || /[\u0000-\u001f]/.test(n)) {
        throw new Error(`Invalid name in archive: ${JSON.stringify(name)}`);
    }
    return n;
}

// WinZip AES (AE-2): key material from PBKDF2-HMAC-SHA1 (1000 rounds), AES-256 in counter mode with a little-endian
// counter starting at 1, HMAC-SHA1 of the ciphertext (first 10 bytes) after the data. Specification:
// https://www.winzip.com/en/support/aes-encryption/
function aesEntry(password) {
    const salt = crypto.randomBytes(16);
    const material = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, 66, 'sha1');
    const cipher = crypto.createCipheriv('aes-256-ecb', material.subarray(0, 32), null);
    cipher.setAutoPadding(false);
    const mac = crypto.createHmac('sha1', material.subarray(32, 64));
    let counter = 0n;
    let stream = Buffer.alloc(0); // keystream not used yet
    return {
        header: Buffer.concat([salt, material.subarray(64, 66)]),
        encrypt(plain) {
            if (stream.length < plain.length) {
                const blocks = Math.ceil((plain.length - stream.length) / 16);
                const counters = Buffer.alloc(blocks * 16);
                for (let i = 0; i < blocks; i++) { counter += 1n; counters.writeBigUInt64LE(counter, i * 16); }
                stream = Buffer.concat([stream, cipher.update(counters)]);
            }
            const out = Buffer.allocUnsafe(plain.length);
            for (let i = 0; i < plain.length; i++) out[i] = plain[i] ^ stream[i];
            stream = stream.subarray(plain.length);
            mac.update(out);
            return out;
        },
        trailer: () => mac.digest().subarray(0, 10),
    };
}
// Extra field 0x9901: AE-2, vendor "AE", AES-256, real compression method deflate.
const AES_EXTRA = Buffer.from([0x01, 0x99, 0x07, 0x00, 0x02, 0x00, 0x41, 0x45, 0x03, 0x08, 0x00]);

function createZipWriter(output, { modified = new Date(), password = null } = {}) {
    if (password !== null && (typeof password !== 'string' || !password.length)) throw new Error('The archive password must be a non-empty text');
    const encrypted = password !== null;
    const flags = encrypted ? 0x0809 : 0x0808;   // (encrypted +) data descriptor + UTF-8 names
    const method = encrypted ? 99 : 8;            // 99: AES, the real method is in the extra field
    const needed = encrypted ? 51 : 20;
    const extra = encrypted ? AES_EXTRA : Buffer.alloc(0);
    const entries = [];
    const names = new Set();
    let offset = 0;
    let finished = false;
    let queue = Promise.resolve();
    const stamp = dosDateTime(modified);

    async function write(buffer) {
        offset += buffer.length;
        if (offset > LIMIT) throw new Error('The archive would exceed 4 GB');
        if (!output.write(buffer)) await once(output, 'drain');
    }

    // source: an async iterable of Buffers
    async function addEntry(rawName, source) {
        if (finished) throw new Error('The archive is already finished');
        const name = safeName(rawName);
        if (names.has(name)) throw new Error(`Duplicate name in archive: ${name}`);
        if (entries.length >= MAX_ENTRIES) throw new Error('Too many files for one archive');
        names.add(name);
        const nameBytes = Buffer.from(name, 'utf8');
        const headerOffset = offset;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(needed, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(stamp.time, 10);
        local.writeUInt16LE(stamp.date, 12);
        // crc and sizes (14..25) stay 0: they follow in the data descriptor
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(extra.length, 28);
        await write(local);
        await write(nameBytes);
        if (extra.length) await write(extra);
        const aes = encrypted ? aesEntry(password) : null;
        let compressed = 0;
        if (aes) { await write(aes.header); compressed += aes.header.length; }

        let crc = 0;
        let size = 0;
        const deflate = zlib.createDeflateRaw({ level: 6 });
        const pump = (async () => {
            for await (const chunk of deflate) {
                const out = aes ? aes.encrypt(chunk) : chunk;
                compressed += out.length;
                await write(out);
            }
        })();
        try {
            for await (const piece of source) {
                const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
                crc = zlib.crc32(chunk, crc);
                size += chunk.length;
                if (size > LIMIT) throw new Error(`${name} is larger than 4 GB`);
                if (!deflate.write(chunk)) await once(deflate, 'drain');
            }
            deflate.end();
            await pump;
            if (aes) { const tag = aes.trailer(); compressed += tag.length; await write(tag); }
        } catch (error) {
            deflate.destroy();
            await pump.catch(() => {});
            throw error;
        }

        const descriptor = Buffer.alloc(16);
        descriptor.writeUInt32LE(0x08074b50, 0);
        // AE-2 stores no CRC (the HMAC protects the data instead)
        const storedCrc = aes ? 0 : crc >>> 0;
        descriptor.writeUInt32LE(storedCrc, 4);
        descriptor.writeUInt32LE(compressed, 8);
        descriptor.writeUInt32LE(size, 12);
        await write(descriptor);
        entries.push({ nameBytes, crc: storedCrc, compressed, size, headerOffset });
        return { name, size, compressed };
    }

    // Entries are written one after another, even if callers do not await each call.
    const serial = fn => (...args) => {
        const run = queue.then(() => fn(...args));
        queue = run.catch(() => {});
        return run;
    };

    async function finish() {
        await queue;
        if (finished) return;
        finished = true;
        const start = offset;
        for (const e of entries) {
            const central = Buffer.alloc(46);
            central.writeUInt32LE(0x02014b50, 0);
            central.writeUInt16LE(0x0314, 4);       // made by: UNIX, spec 2.0 (keeps permissions readable)
            central.writeUInt16LE(needed, 6);
            central.writeUInt16LE(flags, 8);
            central.writeUInt16LE(method, 10);
            central.writeUInt16LE(stamp.time, 12);
            central.writeUInt16LE(stamp.date, 14);
            central.writeUInt32LE(e.crc, 16);
            central.writeUInt32LE(e.compressed, 20);
            central.writeUInt32LE(e.size, 24);
            central.writeUInt16LE(e.nameBytes.length, 28);
            central.writeUInt16LE(extra.length, 30);
            central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
            central.writeUInt32LE(e.headerOffset, 42);
            await write(central);
            await write(e.nameBytes);
            if (extra.length) await write(extra);
        }
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(entries.length, 8);
        end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(offset - start, 12);
        end.writeUInt32LE(start, 16);
        await write(end);
        output.end();
        await once(output, 'finish');
    }

    return {
        addBuffer: serial((name, buffer) => addEntry(name, [Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')])),
        addStream: serial((name, iterable) => addEntry(name, iterable)),
        addFile: serial((name, filePath) => addEntry(name, fs.createReadStream(filePath))),
        finish,
        get count() { return entries.length; },
        encrypted,
    };
}

module.exports = { createZipWriter };
