// A small Excel (.xlsx) workbook writer: text and number cells, a bold frozen header row, one sheet per table.
// Uses utils/zipWriter.js (an .xlsx file is a ZIP of XML parts). Unlike CSV, a workbook opens the same way in Excel
// whatever the computer's language settings (French Windows expects ';' in CSV files).
//
//   const buffer = await buildWorkbook([{ name: 'Students', header: ['Matricule', 'Name'], rows: [['S1', 'Ada']] }]);
const { PassThrough } = require('node:stream');
const { createZipWriter } = require('./zipWriter');

const MAX_ROWS = 1048576;
const MAX_CELL = 32767;

// XML 1.0 refuses most control characters; they are removed rather than producing a file Excel will not open.
function xml(text) {
    return String(text)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function column(index) {
    let s = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
}

// Sheet names: at most 31 characters, none of []:*?/\ , unique ignoring case.
function sheetNames(names) {
    const used = new Set();
    return names.map(raw => {
        const base = String(raw).replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet';
        let name = base;
        for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
        used.add(name.toLowerCase());
        return name;
    });
}

function cell(ref, value, style) {
    const s = style ? ` s="${style}"` : '';
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`;
    const text = String(value).slice(0, MAX_CELL);
    return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
}

function* sheetXml({ header, rows }) {
    yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        + `<cols>${header.map((h, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(45, Math.max(10, String(h).length + 4))}" customWidth="1"/>`).join('')}</cols>`
        + '<sheetData>';
    yield `<row r="1">${header.map((h, i) => cell(`${column(i)}1`, h, 1)).join('')}</row>`;
    let r = 1;
    let batch = '';
    for (const values of rows) {
        r++;
        batch += `<row r="${r}">${values.map((v, i) => cell(`${column(i)}${r}`, v)).join('')}</row>`;
        if (batch.length > 1 << 16) { yield batch; batch = ''; }
    }
    yield batch + '</sheetData>'
        + (rows.length ? `<autoFilter ref="A1:${column(header.length - 1)}${r}"/>` : '')
        + '</worksheet>';
}

const toBuffers = async function* (strings) { for (const s of strings) yield Buffer.from(s, 'utf8'); };

async function buildWorkbook(sheets) {
    if (!sheets.length) throw new Error('A workbook needs at least one sheet');
    for (const s of sheets) {
        if (s.rows.length + 1 > MAX_ROWS) throw new Error(`Sheet ${s.name} has more rows than Excel allows`);
    }
    const names = sheetNames(sheets.map(s => s.name));
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));
    const zip = createZipWriter(out);
    const parts = sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
    await zip.addBuffer('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        + parts + '</Types>');
    await zip.addBuffer('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '</Relationships>');
    await zip.addBuffer('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + `<sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
        + (names.some((_, i) => sheets[i].rows.length)
            ? `<definedNames>${names.map((n, i) => sheets[i].rows.length
                ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(n.replace(/'/g, "''"))}'!$A$1:$${column(sheets[i].header.length - 1)}$${sheets[i].rows.length + 1}</definedName>` : '').join('')}</definedNames>`
            : '')
        + '</workbook>');
    await zip.addBuffer('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
        + `<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
        + '</Relationships>');
    await zip.addBuffer('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
        + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
        + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
        + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        + '</styleSheet>');
    for (let i = 0; i < sheets.length; i++) await zip.addStream(`xl/worksheets/sheet${i + 1}.xml`, toBuffers(sheetXml(sheets[i])));
    await zip.finish();
    return Buffer.concat(chunks);
}

module.exports = { buildWorkbook, sheetNames };
