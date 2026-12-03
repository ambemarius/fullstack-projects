// Pupil photos: the upload checks (middlewares/upload.js), the upload-limit answers (middlewares/globalErrHandler.js)
// and migration 028. The full flow runs against both databases in the parity checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('isRealImage accepts JPEG, PNG and WebP by their first bytes and refuses anything else', () => {
    const { isRealImage } = require('../middlewares/upload');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photo-'));
    const file = (name, bytes) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from(bytes)); return p; };
    assert.equal(isRealImage(file('a.jpg', [0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), true);
    assert.equal(isRealImage(file('a.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), true);
    assert.equal(isRealImage(file('a.webp', [...Buffer.from('RIFF'), 1, 2, 3, 4, ...Buffer.from('WEBP')])), true);
    assert.equal(isRealImage(file('evil.jpg', [...Buffer.from('<script>alert(1)</script>')])), false);
    assert.equal(isRealImage(file('gif.png', [...Buffer.from('GIF89a')])), false);
    assert.equal(isRealImage(file('empty.jpg', [])), false);
    assert.equal(isRealImage(path.join(dir, 'missing.jpg')), false);
});

test('removeUpload deletes only files inside the upload folder', () => {
    const { removeUpload, UPLOAD_DIR } = require('../middlewares/upload');
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const name = `photos-test-${process.pid}.jpg`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), 'x');
    assert.equal(removeUpload(`/files/${name}`), true);
    assert.equal(fs.existsSync(path.join(UPLOAD_DIR, name)), false);
    assert.equal(removeUpload(null), false);
    assert.equal(removeUpload('/files/.hidden'), false);
    const outside = path.join(os.tmpdir(), `outside-${process.pid}.txt`);
    fs.writeFileSync(outside, 'keep');
    removeUpload(`../${path.basename(outside)}`);
    removeUpload(outside);
    assert.equal(fs.existsSync(outside), true, 'a path outside the upload folder is never deleted');
    fs.rmSync(outside);
});

test('upload limits answer clearly instead of "unexpected error"', () => {
    const { globalErrHandler } = require('../middlewares/globalErrHandler');
    const answer = err => {
        let status, body;
        const res = { headersSent: false, status(s) { status = s; return this; }, json(b) { body = b; return this; } };
        globalErrHandler(err, { accepts: () => false, headers: {}, get: () => '', method: 'PUT', originalUrl: '/api/v1/students/1/photo' }, res, () => {});
        return [status, body.message];
    };
    assert.deepEqual(answer(Object.assign(new Error('File too large'), { name: 'MulterError', code: 'LIMIT_FILE_SIZE' })), [413, 'The file is too large (at most 5 MB).']);
    assert.deepEqual(answer(Object.assign(new Error('Unexpected field'), { name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE' })), [400, 'Send one file in the expected field.']);
});

test('migration 028 only adds the photo column, on both engines', () => {
    const mssql = fs.readFileSync(path.join(__dirname, '../migrations/028_student_photo.sql'), 'utf8');
    const pg = fs.readFileSync(path.join(__dirname, '../migrations/postgres/028_student_photo.sql'), 'utf8');
    const code = text => text.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
    assert.match(code(mssql), /ALTER TABLE dbo\.students ADD photo NVARCHAR\(200\) NULL/);
    assert.match(code(pg), /ALTER TABLE students ADD COLUMN photo VARCHAR\(200\) NULL/);
    for (const text of [code(mssql), code(pg)]) assert.doesNotMatch(text, /\b(DROP|DELETE|UPDATE)\b/i);
});
