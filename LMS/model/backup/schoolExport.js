// One school's complete data as a ZIP archive the school can keep and open without KodoSchool.
// Runs on SQL Server and PostgreSQL. What goes in is decided by model/backup/exportCatalog.js.
//
//   KodoSchool_<CODE>_<date>.zip
//   ├── START HERE.html            the whole school readable in any browser, offline (model/backup/offlineViewer.js)
//   ├── README.txt                 what each part is (English and French)
//   ├── spreadsheets/<CODE>_school_data.xlsx   one sheet per area, for people (opens in any Excel language)
//   ├── spreadsheets/*.csv         the same sheets as CSV (UTF-8), for other programs
//   ├── data/schema.json           every exported table: columns, types, primary key, database version
//   ├── data/<table>.jsonl         every row of the school, one JSON object per line (exact values, for restoring)
//   ├── files/…                    uploaded files the data refers to (staff documents, report card logo, signature)
//   └── manifest.json              school, date, row counts and the SHA-256 of every other file
//
// Every table with a school_id column is exported, filtered on the school (and by row-level security on
// PostgreSQL). School tables are read in one snapshot (PostgreSQL REPEATABLE READ; SQL Server SNAPSHOT when the
// database allows it, otherwise read committed, noted in the manifest). Password hashes and tokens are never exported.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sql, engine, pool, poolConnect } = require('../../config/database');
const { runWithSchool, runWithoutSchool } = require('../../utils/tenant');
const { createZipWriter } = require('../../utils/zipWriter');
const { buildWorkbook } = require('../../utils/xlsxWriter');
const catalog = require('./exportCatalog');
const { buildViewer } = require('./offlineViewer');

const FORMAT = 'kodoschool-school-export';
const FORMAT_VERSION = 1;
const PAGE = 5000;
const SCHEMA = engine === 'postgres' ? 'public' : 'dbo';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

const quote = name => {
    if (!IDENTIFIER.test(name)) throw new Error(`Unexpected table or column name: ${name}`);
    return `"${name}"`;
};

// ---------------------------------------------------------------- values
// Both drivers return slightly different JS values; the export writes the same text for both.
function kindOf(type) {
    const t = String(type).toLowerCase();
    if (/^(int|integer|smallint|tinyint)$/.test(t)) return 'integer';
    if (t === 'bigint') return 'bigint';
    if (/^(decimal|numeric|money|smallmoney|float|real|double precision)$/.test(t)) return 'decimal';
    if (/^(bit|boolean)$/.test(t)) return 'boolean';
    if (t === 'date') return 'date';
    if (/^time( without time zone)?$/.test(t)) return 'time';
    if (/^(datetime|datetime2|smalldatetime|datetimeoffset|timestamp( with(out)? time zone)?)$/.test(t)) return 'timestamp';
    if (/^(uniqueidentifier|uuid)$/.test(t)) return 'uuid';
    if (/^(binary|varbinary|image|bytea)$/.test(t)) return 'binary';
    return 'text';
}

function normalise(value, kind) {
    if (value === null || value === undefined) return null;
    switch (kind) {
        case 'integer': return Number(value);
        case 'bigint': return String(value); // exact on both drivers (JSON numbers lose digits past 2^53)
        case 'decimal': return typeof value === 'number' ? value : Number(value);
        case 'boolean': return Boolean(value);
        case 'date': return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
        case 'time': return value instanceof Date ? value.toISOString().slice(11, 19) : String(value).slice(0, 8);
        case 'timestamp': return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
        case 'uuid': return String(value).toLowerCase();
        case 'binary': return Buffer.isBuffer(value) ? value.toString('base64') : String(value);
        default: return String(value);
    }
}

// ---------------------------------------------------------------- CSV (for programs; people use the workbook)
function csvCell(value) {
    if (value === null || value === undefined) return '';
    let s = typeof value === 'number' ? String(value) : String(value);
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a spreadsheet must not run it as a formula
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (header, rows) => '\uFEFF' + [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

function timeFormatter(timeZone) {
    let zone = 'Africa/Douala';
    try { if (timeZone) { new Intl.DateTimeFormat('en-GB', { timeZone }); zone = timeZone; } } catch { /* keep the default */ }
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return {
        zone,
        when(iso) {
            if (!iso) return null;
            const d = new Date(iso);
            if (Number.isNaN(d.getTime())) return String(iso);
            const p = Object.fromEntries(format.formatToParts(d).map(x => [x.type, x.value]));
            return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
        },
    };
}

// ---------------------------------------------------------------- reading the database
async function query(statement, params = {}, target = pool) {
    const r = target.request ? target.request() : new sql.Request(target);
    for (const [name, [type, value]] of Object.entries(params)) r.input(name, type, value);
    return r.query(statement);
}

// Every base table: its columns, types and primary key, and how the export treats it.
async function describeTables() {
    const columns = (await query(`SELECT c.TABLE_NAME AS table_name, c.COLUMN_NAME AS column_name, c.DATA_TYPE AS data_type,
            c.IS_NULLABLE AS is_nullable, c.ORDINAL_POSITION AS position
        FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA = @schema`, { schema: [sql.NVarChar(128), SCHEMA] })).recordset;
    const keys = (await query(`SELECT k.TABLE_NAME AS table_name, k.COLUMN_NAME AS column_name, k.ORDINAL_POSITION AS position
        FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS c JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
            ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND k.TABLE_NAME = c.TABLE_NAME
        WHERE c.CONSTRAINT_TYPE = 'PRIMARY KEY' AND c.TABLE_SCHEMA = @schema`, { schema: [sql.NVarChar(128), SCHEMA] })).recordset;

    const tables = new Map();
    for (const c of columns) {
        const table = tables.get(c.table_name) || tables.set(c.table_name, { name: c.table_name, key: c.table_name.toLowerCase(), columns: [], primaryKey: [] }).get(c.table_name);
        table.columns.push({ name: c.column_name, sourceType: c.data_type, type: kindOf(c.data_type), nullable: c.is_nullable === 'YES', position: Number(c.position) });
    }
    for (const k of [...keys].sort((a, b) => Number(a.position) - Number(b.position))) tables.get(k.table_name)?.primaryKey.push(k.column_name);

    const problems = [];
    for (const table of tables.values()) {
        table.columns.sort((a, b) => a.position - b.position);
        const school = table.columns.some(c => c.name === 'school_id');
        table.scope = school ? 'school' : catalog.GLOBAL_TABLES[table.key];
        if (!table.scope) { problems.push(`table ${table.name} has no school_id and is not listed in GLOBAL_TABLES`); continue; }
        if (table.scope === 'skip') continue;
        table.omitted = table.columns.filter(c => catalog.SECRET_COLUMN.test(c.name)).map(c => c.name);
        table.exported = table.columns.filter(c => !catalog.SECRET_COLUMN.test(c.name));
        const files = catalog.FILE_COLUMNS[table.key] || [];
        for (const c of table.exported) {
            if (catalog.FILE_LIKE_COLUMN.test(c.name) && !files.includes(c.name)) problems.push(`column ${table.name}.${c.name} looks like a file and is not listed in FILE_COLUMNS`);
        }
        table.fileColumns = files.filter(f => table.exported.some(c => c.name === f));
    }
    if (problems.length) {
        throw Object.assign(new Error(`The school export does not know how to treat: ${problems.join('; ')}. Classify them in model/backup/exportCatalog.js.`), { code: 'EXPORT_UNCLASSIFIED' });
    }
    return [...tables.values()].filter(t => t.scope !== 'skip').sort((a, b) => a.key.localeCompare(b.key));
}

async function* readRows(table, target, where, params) {
    const order = (table.primaryKey.length ? table.primaryKey : table.exported.map(c => c.name)).map(quote).join(', ');
    const select = table.exported.map(c => quote(c.name)).join(', ');
    for (let skip = 0; ; skip += PAGE) {
        const rows = (await query(`SELECT ${select} FROM ${quote(table.name)}${where} ORDER BY ${order} OFFSET ${skip} ROWS FETCH NEXT ${PAGE} ROWS ONLY`, params, target)).recordset;
        for (const row of rows) {
            const out = {};
            for (const c of table.exported) out[c.name] = normalise(row[c.name], c.type);
            yield out;
        }
        if (rows.length < PAGE) return;
    }
}

// A consistent read of the school's tables when the engine allows it.
// SQL Server only allows SNAPSHOT when the database has ALLOW_SNAPSHOT_ISOLATION ON: ask first instead of trying,
// because a refused SNAPSHOT transaction fails every statement on its connection (error 3952).
async function snapshotAllowed() {
    if (engine === 'postgres') return true;
    try {
        const row = (await query('SELECT snapshot_isolation_state AS state FROM sys.databases WHERE database_id = DB_ID()')).recordset[0]; // portable-sql: ignore (SQL Server branch)
        return Boolean(row && Number(row.state) === 1);
    } catch {
        return false;
    }
}

async function openSnapshot() {
    const none = { target: pool, consistent: false, close: async () => {} };
    if (!await snapshotAllowed()) return none;
    const tx = pool.transaction();
    try {
        await tx.begin(engine === 'postgres' ? sql.ISOLATION_LEVEL.REPEATABLE_READ : sql.ISOLATION_LEVEL.SNAPSHOT);
        await query('SELECT COUNT(*) AS n FROM schools', {}, tx);
        return { target: tx, consistent: true, close: () => tx.commit() };
    } catch {
        await tx.rollback().catch(() => {});
        return none;
    }
}

async function schemaVersion() {
    try {
        const rows = (await query('SELECT version FROM schema_migrations')).recordset.map(r => String(r.version)).sort();
        return { latest: rows[rows.length - 1] || null, applied: rows };
    } catch {
        return { latest: null, applied: [] };
    }
}

// ---------------------------------------------------------------- the archive
const README = ({ school, generatedAt, zone, sheets, consistent, missingFiles }) => `KodoSchool - school data export / export des données de l'établissement
=====================================================================================

School / Établissement : ${school.name} (${school.code})
Exported / Exporté le  : ${generatedAt} (UTC). Dates and times in the spreadsheets are in ${zone}.

ENGLISH
-------
This archive holds all of your school's data in KodoSchool on the date above. Keep it somewhere safe
(an external drive, a second computer, your own cloud storage). It contains personal data about pupils,
parents and staff: store it as carefully as your paper registers.

You do not need KodoSchool to read it. First extract the whole ZIP file (right-click, "Extract All";
for a password-protected file use 7-Zip), then:

  START HERE.html
      Open it with any web browser (Chrome, Edge, Firefox). Find a pupil and see their marks, absences,
      fees and photo; browse and print every list. Works without internet. English and French.
  spreadsheets/${school.code}_school_data.xlsx
      Open with Excel, LibreOffice Calc or Google Sheets. One sheet per area:
      ${sheets.join(', ')}.
  spreadsheets/*.csv
      The same sheets as CSV files (UTF-8), for other programs.
  files/
      Uploaded documents the data refers to (staff documents, report card logo and signature).
  data/
      The complete, exact copy of every record, one file per table (JSON lines), with data/schema.json
      describing each table. Used to restore the school into KodoSchool or move it to another system.
      Anything not in the spreadsheets (report card settings, staff duties, history...) is here.
  manifest.json
      Row counts, and a SHA-256 checksum for every file. To check that a file is complete and unchanged:
      Windows PowerShell:  Get-FileHash -Algorithm SHA256 "data\\students.jsonl"
      and compare with the value in manifest.json.

Passwords are not included.
${consistent ? '' : '\nNote: this database could not take a single snapshot; records changed during the export may differ slightly.\n'}${missingFiles.length ? `\nNote: ${missingFiles.length} referenced file(s) were missing on the server and are not included (listed in manifest.json).\n` : ''}
FRANÇAIS
--------
Cette archive contient toutes les données de votre établissement dans KodoSchool à la date ci-dessus.
Conservez-la en lieu sûr (disque externe, second ordinateur, votre propre stockage en ligne). Elle
contient des données personnelles sur les élèves, les parents et le personnel : protégez-la comme vos
registres papier.

KodoSchool n'est pas nécessaire pour la lire. Extrayez d'abord tout le fichier ZIP (clic droit,
« Extraire tout » ; pour un fichier protégé par mot de passe, utilisez 7-Zip), puis :

  START HERE.html
      À ouvrir avec un navigateur (Chrome, Edge, Firefox). Recherchez un élève et voyez ses notes,
      absences, frais et sa photo ; consultez et imprimez toutes les listes. Sans internet. En français et en anglais.
  spreadsheets/${school.code}_school_data.xlsx
      À ouvrir avec Excel, LibreOffice Calc ou Google Sheets. Une feuille par domaine
      (élèves, personnel, parents, classes, matières, notes, absences, frais, bibliothèque, laboratoire...).
  spreadsheets/*.csv
      Les mêmes feuilles au format CSV (UTF-8), pour d'autres logiciels.
  files/
      Les documents téléversés auxquels les données renvoient.
  data/
      La copie complète et exacte de chaque enregistrement, un fichier par table (lignes JSON), décrite
      par data/schema.json. Sert à restaurer l'établissement dans KodoSchool ou à le transférer ailleurs.
  manifest.json
      Le nombre d'enregistrements et l'empreinte SHA-256 de chaque fichier, pour vérifier qu'il est
      complet et intact (PowerShell : Get-FileHash -Algorithm SHA256 "data\\students.jsonl").

Les mots de passe des comptes ne sont pas inclus.
`;

// Writes the archive to `output` (a writable stream). Returns the manifest.
// password: optional; the archive is then encrypted with AES-256 (utils/zipWriter.js), opened with 7-Zip or similar.
async function exportSchool({ schoolId, output, uploadDir, password = null, now = new Date(), log = () => {} }) {
    if (!Number.isSafeInteger(schoolId) || schoolId < 1) throw new Error('Choose a school to export.');
    await poolConnect;
    const generatedAt = now.toISOString();

    const { school, tables, version, reference } = await runWithoutSchool(async () => {
        const row = (await query('SELECT * FROM schools WHERE id = @id', { id: [sql.Int, schoolId] })).recordset[0];
        if (!row) throw Object.assign(new Error('School not found.'), { statusCode: 404 });
        const described = await describeTables();
        const ref = {};
        for (const t of described.filter(x => x.scope !== 'school')) {
            const where = t.scope === 'own' ? ' WHERE id = @school' : '';
            ref[t.key] = [];
            for await (const r of readRows(t, pool, where, { school: [sql.Int, schoolId] })) ref[t.key].push(r);
        }
        return { school: row, tables: described, version: await schemaVersion(), reference: ref };
    });
    const { when, zone } = timeFormatter(school.timezone);

    const zip = createZipWriter(output, { modified: now, password });
    const entries = [];
    const add = async (name, content) => {
        const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        await zip.addBuffer(name, buffer);
        entries.push({ path: name, bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') });
    };

    // School tables, read in one snapshot inside the school's context.
    const rows = { ...reference };
    const counts = {};
    let consistent = false;
    await runWithSchool(schoolId, async () => {
        const snapshot = await openSnapshot();
        consistent = snapshot.consistent;
        try {
            for (const t of tables.filter(x => x.scope === 'school')) {
                const list = [];
                const hash = crypto.createHash('sha256');
                let bytes = 0;
                const lines = async function* () {
                    for await (const r of readRows(t, snapshot.target, ' WHERE school_id = @school', { school: [sql.Int, schoolId] })) {
                        list.push(r);
                        const line = Buffer.from(JSON.stringify(r) + '\n', 'utf8');
                        hash.update(line);
                        bytes += line.length;
                        yield line;
                    }
                };
                await zip.addStream(`data/${t.key}.jsonl`, lines());
                entries.push({ path: `data/${t.key}.jsonl`, bytes, sha256: hash.digest('hex') });
                rows[t.key] = list;
                counts[t.key] = list.length;
                log(`${t.key}: ${list.length}`);
            }
        } finally {
            await snapshot.close().catch(() => {});
        }
    });
    for (const t of tables.filter(x => x.scope !== 'school')) {
        await add(`data/${t.key}.jsonl`, rows[t.key].map(r => JSON.stringify(r) + '\n').join(''));
        counts[t.key] = rows[t.key].length;
    }
    await add('data/schema.json', JSON.stringify({
        format: FORMAT, formatVersion: FORMAT_VERSION, sourceEngine: engine, databaseVersion: version,
        tables: Object.fromEntries(tables.map(t => [t.key, {
            sourceName: t.name, scope: t.scope === 'school' ? 'school' : t.scope === 'own' ? 'this school only' : 'shared reference data',
            primaryKey: t.primaryKey, omittedColumns: t.omitted,
            columns: t.exported.map(c => ({ name: c.name, type: c.type, sourceType: c.sourceType, nullable: c.nullable })),
            ...(t.fileColumns.length ? { fileColumns: t.fileColumns } : {}),
        }])),
    }, null, 2));

    // Uploaded files the data names.
    const missingFiles = [];
    const seenFiles = new Set();
    for (const t of tables.filter(x => x.fileColumns.length)) {
        for (const r of rows[t.key]) {
            for (const column of t.fileColumns) {
                if (!r[column]) continue;
                const name = path.basename(String(r[column]).replace(/\\/g, '/'));
                if (seenFiles.has(name)) continue;
                seenFiles.add(name);
                const file = uploadDir && FILE_NAME.test(name) ? path.join(uploadDir, name) : null;
                if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
                    missingFiles.push({ table: t.key, column, value: String(r[column]) });
                    continue;
                }
                const hash = crypto.createHash('sha256');
                let bytes = 0;
                await zip.addStream(`files/${name}`, (async function* () {
                    for await (const chunk of fs.createReadStream(file)) { hash.update(chunk); bytes += chunk.length; yield chunk; }
                })());
                entries.push({ path: `files/${name}`, bytes, sha256: hash.digest('hex') });
            }
        }
    }

    // Spreadsheets.
    const t = Object.fromEntries(Object.entries(rows));
    const ctx = { t, l: catalog.lookups(t), when };
    const sheets = catalog.SHEETS.filter(s => s.needs.every(n => Array.isArray(t[n]))).map(s => ({ name: s.name, file: s.file, header: s.header, rows: s.rows(ctx) }));
    if (sheets.length) {
        await add(`spreadsheets/${school.code}_school_data.xlsx`, await buildWorkbook(sheets));
        for (const s of sheets) await add(`spreadsheets/${s.file}`, csv(s.header, s.rows));
    }

    // The offline viewer: the same sheets, built into one page; photos only when the file is in the archive.
    const included = new Set(entries.map(e => e.path));
    const photos = {};
    for (const st of rows.students || []) {
        const name = st.photo ? `files/${path.basename(String(st.photo).replace(/\\/g, '/'))}` : null;
        if (name && included.has(name)) photos[st.matricule] = name;
    }
    await add('START HERE.html', buildViewer({
        school: { name: school.name, code: school.code, educationSystem: school.education_system ?? null, timeZone: zone },
        generatedAtLocal: when(generatedAt), sheets, photos,
    }));

    await add('README.txt', README({ school, generatedAt, zone, sheets: sheets.map(s => s.name), consistent, missingFiles }).replace(/\n/g, '\r\n'));

    const manifest = {
        format: FORMAT, formatVersion: FORMAT_VERSION, generatedAt,
        school: { id: school.id, code: school.code, name: school.name, educationSystem: school.education_system ?? null, timeZone: zone },
        sourceEngine: engine, databaseVersion: version.latest, consistentSnapshot: consistent,
        rows: counts, missingFiles, passwordsIncluded: false, encrypted: Boolean(password),
        files: entries,
    };
    await zip.addBuffer('manifest.json', JSON.stringify(manifest, null, 2));
    await zip.finish();
    return manifest;
}

// A file name for the archive: KodoSchool_<CODE>_<YYYY-MM-DD_HHMM>.zip (UTC).
function archiveName(code, now = new Date()) {
    const safe = String(code || 'SCHOOL').replace(/[^A-Za-z0-9_-]/g, '_');
    return `KodoSchool_${safe}_${now.toISOString().slice(0, 16).replace('T', '_').replace(':', '')}.zip`;
}

module.exports = { exportSchool, archiveName, describeTables, normalise, kindOf, csv, FORMAT, FORMAT_VERSION };
