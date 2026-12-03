// School export building blocks: the ZIP writer, the workbook writer, value normalisation, CSV and the sheets.
// (The full export runs against both databases in the parity checks.)
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { PassThrough } = require('node:stream');
const { createZipWriter } = require('../utils/zipWriter');
const { buildWorkbook, sheetNames } = require('../utils/xlsxWriter');
const { normalise, kindOf, csv } = require('../model/backup/schoolExport');
const catalog = require('../model/backup/exportCatalog');

// Reads an archive back through its central directory (what unzip tools do).
function unzip(buffer) {
    const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const count = buffer.readUInt16LE(end + 10);
    let at = buffer.readUInt32LE(end + 16);
    const files = {};
    for (let i = 0; i < count; i++) {
        assert.equal(buffer.readUInt32LE(at), 0x02014b50);
        const crc = buffer.readUInt32LE(at + 16), compressed = buffer.readUInt32LE(at + 20), size = buffer.readUInt32LE(at + 24);
        const nameLength = buffer.readUInt16LE(at + 28), extra = buffer.readUInt16LE(at + 30), comment = buffer.readUInt16LE(at + 32);
        const local = buffer.readUInt32LE(at + 42);
        const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
        const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
        const data = zlib.inflateRawSync(buffer.subarray(start, start + compressed));
        assert.equal(data.length, size, `${name} size`);
        assert.equal(zlib.crc32(data) >>> 0, crc, `${name} crc`);
        files[name] = data;
        at += 46 + nameLength + extra + comment;
    }
    return files;
}

async function zipToBuffer(fill) {
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));
    const zip = createZipWriter(out);
    await fill(zip);
    await zip.finish();
    return Buffer.concat(chunks);
}

test('zip writer: entries read back exactly, with UTF-8 names, empty and large entries', async () => {
    const big = Buffer.from('x'.repeat(300000) + 'end');
    const buffer = await zipToBuffer(async zip => {
        zip.addBuffer('README.txt', 'Élève, café ✓');
        zip.addBuffer('données/élèves.jsonl', '{"a":1}\n');
        zip.addBuffer('empty.txt', Buffer.alloc(0));
        await zip.addStream('big.bin', (async function* () { yield big.subarray(0, 1000); yield big.subarray(1000); })());
    });
    const files = unzip(buffer);
    assert.deepEqual(Object.keys(files), ['README.txt', 'données/élèves.jsonl', 'empty.txt', 'big.bin']);
    assert.equal(files['README.txt'].toString('utf8'), 'Élève, café ✓');
    assert.equal(files['empty.txt'].length, 0);
    assert.ok(files['big.bin'].equals(big));
});

test('zip writer: refuses names that would escape the folder, and duplicates', async () => {
    await zipToBuffer(async zip => {
        for (const bad of ['../evil.txt', '/abs.txt', 'a//b', 'a/../b', 'nul\u0000.txt']) await assert.rejects(zip.addBuffer(bad, 'x'), /Invalid name/);
        await zip.addBuffer('a.txt', 'x');
        await assert.rejects(zip.addBuffer('a.txt', 'y'), /Duplicate/);
    });
});

test('workbook: a valid package with one sheet per table; text is never a formula', async () => {
    const files = unzip(await buildWorkbook([
        { name: 'Élèves', header: ['Name', 'Score'], rows: [['=HYPERLINK("http://x")', 14.5], ['A & <B>\u0007', null]] },
        { name: 'Empty', header: ['A'], rows: [] },
    ]));
    for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']) assert.ok(files[part], part);
    const sheet = files['xl/worksheets/sheet1.xml'].toString('utf8');
    assert.match(sheet, /t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;http:\/\/x&quot;\)<\/t>/);
    assert.doesNotMatch(sheet, /<f>/);
    assert.match(sheet, /A &amp; &lt;B&gt;<\/t>/); // control character removed, XML escaped
    assert.match(sheet, /<v>14.5<\/v>/);
    assert.match(files['xl/workbook.xml'].toString('utf8'), /name="Élèves"/);
});

test('workbook: sheet names are made valid and unique', () => {
    assert.deepEqual(sheetNames(['A/B', 'a/b', 'x'.repeat(40), '']), ['A B', 'a b 2', 'x'.repeat(31), 'Sheet']);
});

test('values: both drivers produce the same exported text', () => {
    assert.equal(kindOf('nvarchar'), 'text');
    assert.equal(kindOf('USER-DEFINED'), 'text'); // citext on PostgreSQL
    assert.equal(kindOf('datetime2'), 'timestamp');
    assert.equal(kindOf('timestamp with time zone'), 'timestamp');
    assert.equal(kindOf('bit'), 'boolean');
    const midnight = new Date('2011-05-04T00:00:00Z');
    assert.equal(normalise(midnight, 'date'), '2011-05-04');
    assert.equal(normalise('2011-05-04', 'date'), '2011-05-04');
    assert.equal(normalise(new Date('1970-01-01T07:30:00Z'), 'time'), '07:30:00'); // SQL Server TIME
    assert.equal(normalise('07:30:00', 'time'), '07:30:00');                      // PostgreSQL TIME
    assert.equal(normalise(75000, 'bigint'), '75000');                            // PostgreSQL driver: number
    assert.equal(normalise('75000', 'bigint'), '75000');                          // SQL Server driver: text
    assert.equal(normalise('15.50', 'decimal'), 15.5);
    assert.equal(normalise(1, 'boolean'), true);
    assert.equal(normalise('ABCDEF00-0000-0000-0000-000000000000', 'uuid'), 'abcdef00-0000-0000-0000-000000000000');
    assert.equal(normalise(Buffer.from('hi'), 'binary'), 'aGk=');
    assert.equal(normalise(null, 'text'), null);
});

test('CSV: UTF-8 mark, quoting, and formulas neutralised for spreadsheet programs', () => {
    const text = csv(['Name', 'Note', 'Score'], [['Ngo, Ada', '=1+1', -3], ['Say "hi"', 'line 1\nline 2', null], ['@cmd', '+237 677', 0]]);
    assert.ok(text.startsWith('﻿'));
    assert.equal(text.slice(1), 'Name,Note,Score\r\n"Ngo, Ada",\'=1+1,-3\r\n"Say ""hi""","line 1\nline 2",\r\n\'@cmd,\'+237 677,0\r\n');
});

test('catalog: secret columns and file-like columns are recognised', () => {
    for (const name of ['password', 'password_hash', 'admin_password_hash', 'token_hash', 'csrf_hash', 'reset_token']) assert.ok(catalog.SECRET_COLUMN.test(name), name);
    for (const name of ['must_change_password', 'email', 'matricule', 'passmark']) assert.ok(!catalog.SECRET_COLUMN.test(name), name);
    for (const [table, columns] of Object.entries(catalog.FILE_COLUMNS)) for (const c of columns) assert.ok(catalog.FILE_LIKE_COLUMN.test(c), `${table}.${c}`);
    assert.ok(catalog.FILE_LIKE_COLUMN.test('photo') && catalog.FILE_LIKE_COLUMN.test('studentPhoto') && !catalog.FILE_LIKE_COLUMN.test('profile_version'));
});

test('catalog: every sheet gives each row as many values as its header, even with missing links', () => {
    const t = {
        students: [{ id: 1, matricule: 'S1', firstName: 'Ada', lastName: 'Ngo', currentClassLevel: 1, isWithdrawn: false, createdAt: '2026-01-01T10:00:00.000Z' }],
        teachers: [{ id: 1, firstName: 'Paul', lastName: 'Biya' }], admins: [{ id: 1, name: 'Head' }], auxiliary_staff: [{ id: 1, firstName: 'Ali', lastName: 'Musa' }],
        parents: [{ id: 1, firstName: 'Marie', lastName: 'Ngo' }, { id: 2, firstName: 'Lone', lastName: 'Parent' }], parent_students: [{ parent_id: 1, student_id: 1 }],
        classes: [{ id: 1, section: 'Anglophone', name: 'Form1', stream: 'Normal', rank: 1 }], subjects: [{ id: 1, name: 'Maths', code: 'M' }],
        class_subjects: [{ id: 1, class_id: 1, subject_id: 1 }, { id: 2, class_id: 99, subject_id: 99 }], class_subject_teachers: [{ class_subject_id: 1, teacher_id: 1, term: 'First' }],
        academic_years: [{ id: 1, name: '2026/2027', fromYear: 2026, toYear: 2027, isCurrent: true }],
        subject_scores: [{ student_id: 1, class_subject_id: 1, academic_year_id: 1, term: 'First', sequence: 1, score: 12 }, { student_id: 42, class_subject_id: 77, term: 'Second', sequence: 2, score: 9 }],
        exams: [{ id: 1, name: 'Seq 1', classLevel: 1 }], exam_results: [{ studentId: 1, examId: 1, score: 14 }, { studentId: 9, examId: 9, score: 3 }],
        attendance_registers: [{ id: 1, class_id: 1, lesson_date: '2026-10-01' }], attendance_marks: [{ register_id: 1, student_id: 1, revision: 1, status: 'absent' }, { register_id: 5, student_id: 1, revision: 1, status: 'present' }],
        student_fees: [{ student_id: 1, fee_type: 'Tuition', amount: 1000, paid: true }],
        finance_charges: [{ id: 1, student_id: 1, year_id: 1, amount: '5000' }], finance_payments: [{ id: 1, charge_id: 1, amount: '2000' }, { id: 2, charge_id: 8, amount: '10' }],
        finance_reversals: [], finance_cancellations: [],
        library_copies: [{ id: 1, accession: 'A1', title: 'Book' }], library_events: [{ id: '1', copy_id: 1, action: 'checkout', pupil_id: 1, occurred_at: '2026-10-01T08:00:00.000Z' }, { id: '2', copy_id: 7, action: 'return', staff_type: 'teacher', staff_id: 1 }],
        lab_items: [{ id: 1, name: 'Beaker' }], lab_movements: [{ id: '1', item_id: 1, delta: 3, actor_type: 'admin', actor_id: 1 }, { id: '2', item_id: 5, delta: 1 }],
        timetables: [{ class_id: 1, subject_id: 1, teacher_id: 1, day_of_week: 'Monday' }, { class_id: 4, day_of_week: 'Funday' }],
    };
    const ctx = { t, l: catalog.lookups(t), when: iso => (iso ? String(iso).slice(0, 16).replace('T', ' ') : null) };
    for (const sheet of catalog.SHEETS) {
        assert.ok(sheet.needs.every(n => t[n]), `${sheet.name} test data`);
        const rows = sheet.rows(ctx);
        assert.ok(rows.length > 0, `${sheet.name} has rows`);
        for (const row of rows) assert.equal(row.length, sheet.header.length, `${sheet.name}: ${JSON.stringify(row)}`);
    }
    assert.equal(new Set(catalog.SHEETS.map(s => s.file)).size, catalog.SHEETS.length, 'CSV names are unique');
    const charges = catalog.SHEETS.find(s => s.name === 'Charges').rows(ctx)[0];
    assert.deepEqual([charges[5], charges[8], charges[9]], [5000, 2000, 3000]);
});
