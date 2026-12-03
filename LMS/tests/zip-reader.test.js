// utils/zipReader.js: reads one file back out of an archive (the Excel download of a school backup).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createZipWriter } = require('../utils/zipWriter');
const { readZipEntry } = require('../utils/zipReader');

async function archive(name, entries, options) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zipread-')), name);
    const zip = createZipWriter(fs.createWriteStream(file), options);
    for (const [entryName, data] of entries) await zip.addBuffer(entryName, data);
    await zip.finish();
    return file;
}

test('reads the chosen entry exactly, and null when there is none', async () => {
    const workbook = crypto.randomBytes(200000);
    const file = await archive('a.zip', [['README.txt', 'hello'], ['spreadsheets/DEMO_school_data.xlsx', workbook], ['spreadsheets/students.csv', 'x']]);
    const entry = await readZipEntry(file, n => n.endsWith('_school_data.xlsx'));
    assert.equal(entry.name, 'spreadsheets/DEMO_school_data.xlsx');
    assert.ok(entry.data.equals(workbook));
    assert.equal((await readZipEntry(file, n => n === 'README.txt')).data.toString(), 'hello');
    assert.equal(await readZipEntry(file, n => n === 'missing.txt'), null);
});

test('refuses a password-protected entry instead of handing out its encrypted bytes', async () => {
    const file = await archive('e.zip', [['spreadsheets/DEMO_school_data.xlsx', 'secret']], { password: 'School-Backup 2026!' });
    await assert.rejects(readZipEntry(file, n => n.endsWith('.xlsx')), err => err.code === 'ZIP_ENCRYPTED');
});

test('detects a damaged entry (CRC) and a file that is not an archive', async () => {
    const file = await archive('d.zip', [['big.bin', Buffer.alloc(50000, 7)]]);
    const bytes = fs.readFileSync(file);
    bytes[60] ^= 0xff; // inside the compressed data of the only entry
    fs.writeFileSync(file, bytes);
    await assert.rejects(readZipEntry(file, () => true), err => err.code === 'ZIP_DAMAGED');
    const notZip = path.join(path.dirname(file), 'x.zip');
    fs.writeFileSync(notZip, 'not an archive');
    await assert.rejects(readZipEntry(notZip, () => true), err => err.code === 'ZIP_DAMAGED');
});
