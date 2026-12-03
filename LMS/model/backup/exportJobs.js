// School backups (routes/backup/backupRouter.js). Runs on SQL Server and PostgreSQL.
//
// Exports an administrator asks for on the Backups page:
//  - Only a school administrator, who types their own password again to start one.
//  - Optional ZIP password (AES-256): never stored, held in memory only while the archive is written.
//  - At most DAILY_LIMIT requests per school per day; the archive is kept EXPIRY_HOURS.
// Automatic exports (scheduleAutomatic, run every hour by server.js through maintain()):
//  - 'term': on each end-of-term date the school sets (DD/MM, every year), or within TERM_WINDOW_DAYS after it if
//    the server was off that day;
//  - 'monthly': on or after the 1st of each month, when nobody exported the school yet that month (a safety net);
//  - no password (it cannot be stored); kept AUTO_EXPIRY_DAYS; each occasion at most once per school (unique index
//    on school_exports.occasion, so a restart or a second server never prepares it twice);
//  - if it fails, it is tried again RETRY_AFTER_HOURS later, at most MAX_ATTEMPTS times: the failed row keeps its
//    history under the occasion "<occasion>:failed:<id>", which frees the occasion for the next attempt.
// For every export: one waiting or running per school (unique index), one running at a time on the server, so a big
// school cannot slow everyone down. When the archive expires it is deleted; the row stays as the record of who
// exported the data and when, and every administrator of the school sees that history on the Backups page.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { sql, pool, poolConnect } = require('../../config/database');
const { upsert } = require('../../config/sqlDialect');
const { runWithSchool, runWithoutSchool } = require('../../utils/tenant');
const { exportSchool, archiveName } = require('./schoolExport');
const { readZipEntry } = require('../../utils/zipReader');

const EXPIRY_HOURS = 24;
const AUTO_EXPIRY_DAYS = 14;
const DAILY_LIMIT = 10;
const TERM_WINDOW_DAYS = 30;
const RETRY_AFTER_HOURS = 6;  // a failed automatic export is tried again after this long ...
const MAX_ATTEMPTS = 3;       // ... at most this many times for the same occasion
const DEFAULT_TERM_ENDS = '20/12,31/03,30/06'; // a usual Cameroon school year; each school sets its own dates
const DEFAULT_ZONE = 'Africa/Douala';
const ZIP_PASSWORD = /^[\x20-\x7E]{8,128}$/; // printable ASCII: accented letters are read differently by some unzip programs

const fail = (status, message, field) => Object.assign(new Error(message), { statusCode: status, ...(field ? { field } : {}) });

function exportDirectory() {
    return path.resolve(process.env.EXPORT_DIR || path.join(__dirname, '..', '..', 'exports', 'jobs'));
}

async function query(statement, params = {}) {
    await poolConnect;
    const r = pool.request();
    for (const [name, [type, value]] of Object.entries(params)) r.input(name, type, value);
    return r.query(statement);
}

// ---------------------------------------------------------------- dates (pure, unit-tested)
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // 29 February is not offered: it is not in every year
const pad = n => String(n).padStart(2, '0');

// "31/03, 20/12" -> [{ day: 20, month: 12 }, { day: 31, month: 3 }]: at most 4 dates, each a real day of the year,
// in school-year order (from September).
function parseTermEnds(input) {
    const parts = (Array.isArray(input) ? input : String(input || '').split(',')).map(p => String(p).trim()).filter(Boolean);
    if (parts.length > 4) throw fail(422, 'Give at most four end-of-term dates.', 'termEnds');
    const seen = new Set();
    return parts.map(part => {
        const m = /^(\d{1,2})\s*\/\s*(\d{1,2})$/.exec(part);
        const day = m ? Number(m[1]) : NaN, month = m ? Number(m[2]) : NaN;
        if (!m || month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month - 1]) {
            throw fail(422, `"${part}" is not a date: write the day and month as DD/MM, for example 20/12.`, 'termEnds');
        }
        const key = `${pad(day)}/${pad(month)}`;
        if (seen.has(key)) throw fail(422, `The date ${key} is given twice.`, 'termEnds');
        seen.add(key);
        return { day, month };
    }).sort((a, b) => (a.month + 3) % 12 - (b.month + 3) % 12 || a.day - b.day);
}
const formatTermEnds = list => list.map(d => `${pad(d.day)}/${pad(d.month)}`).join(',');

function zoneOf(timeZone) {
    try { if (timeZone) { new Intl.DateTimeFormat('en-GB', { timeZone }); return timeZone; } } catch { /* unknown zone */ }
    return DEFAULT_ZONE;
}

// The calendar day at `date` in the school's time zone.
function localDay(date, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zoneOf(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(date).map(p => [p.type, p.value]));
    return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
}

// The instant of midnight starting day y-m-d in the school's time zone.
function zonedMidnight(y, m, d, timeZone) {
    const guess = Date.UTC(y, m - 1, d);
    const seen = localDay(new Date(guess), timeZone);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zoneOf(timeZone), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(guess)).map(p => [p.type, p.value]));
    const shown = Date.UTC(seen.y, seen.m - 1, seen.d, Number(parts.hour), Number(parts.minute));
    return new Date(guess - (shown - guess));
}

const dayNumber = ({ y, m, d }) => Math.floor(Date.UTC(y, m - 1, d) / 86400000);
const isoDay = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;

// The automatic exports due on `today` (a local calendar day), most important first:
// each end-of-term date reached in the last TERM_WINDOW_DAYS, then this month's safety net.
function dueOccasions({ today, monthly, termEnds }) {
    const due = [];
    for (const { day, month } of termEnds) {
        for (const y of [today.y, today.y - 1]) {
            const date = { y, m: month, d: day };
            const age = dayNumber(today) - dayNumber(date);
            if (age >= 0 && age <= TERM_WINDOW_DAYS) { due.push({ kind: 'term', occasion: `term:${isoDay(date)}` }); break; }
        }
    }
    if (monthly) due.push({ kind: 'monthly', occasion: `monthly:${today.y}-${pad(today.m)}` });
    return due;
}

// ---------------------------------------------------------------- the service
// BIGINT read as text on both drivers (see migrations/postgres/README.md), turned into a number here.
const COLUMNS = `e.id, e.kind, e.requested_by, e.requested_by_name, e.status, e.encrypted, e.file_name, CAST(e.file_bytes AS VARCHAR(20)) AS file_bytes,
    e.sha256, e.record_count, e.error, e.created_at, e.started_at, e.finished_at, e.expires_at, e.download_count, e.last_downloaded_at,
    d.name AS last_downloaded_by_name`;
const FROM = 'FROM school_exports e LEFT JOIN Admins d ON d.id = e.last_downloaded_by';
const shape = r => ({ ...r, file_bytes: r.file_bytes === null ? null : Number(r.file_bytes), encrypted: Boolean(r.encrypted) });
const isUniqueViolation = error => error && (error.number === 2627 || error.number === 2601);

function createExportJobs({ uploadDir, directory = exportDirectory(), now = () => new Date(), verifyPassword = (plain, hash) => bcrypt.compare(plain, hash) } = {}) {
    let running = Promise.resolve();

    // The archive of a job, if the job id and key are safe to use as a file name.
    const fileOf = row => (row && /^[a-f0-9]{32}$/.test(String(row.file_key || '').trim()) ? path.join(directory, `${String(row.file_key).trim()}.zip`) : null);

    async function getSettings(schoolId) {
        const row = (await query('SELECT monthly, term_ends, updated_at FROM school_backup_settings WHERE school_id = @s', { s: [sql.Int, schoolId] })).recordset[0];
        let termEnds;
        try { termEnds = parseTermEnds(row ? row.term_ends || '' : DEFAULT_TERM_ENDS); } catch { termEnds = []; }
        return { monthly: row ? Boolean(row.monthly) : true, termEnds, termEndsText: formatTermEnds(termEnds).replace(/,/g, ', '), saved: Boolean(row) };
    }

    async function lastDownload(schoolId) {
        return (await query(`SELECT e.last_downloaded_at, d.name AS last_downloaded_by_name ${FROM}
            WHERE e.school_id = @s AND e.last_downloaded_at IS NOT NULL ORDER BY e.last_downloaded_at DESC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY`, { s: [sql.Int, schoolId] })).recordset[0] || null;
    }

    async function history(schoolId) {
        return runWithSchool(schoolId, async () => {
            await expireOld(schoolId);
            const rows = (await query(`SELECT ${COLUMNS} ${FROM} WHERE e.school_id = @s ORDER BY e.created_at DESC, e.id DESC OFFSET 0 ROWS FETCH NEXT 30 ROWS ONLY`,
                { s: [sql.Int, schoolId] })).recordset.map(shape);
            return { exports: rows, lastDownload: await lastDownload(schoolId), expiryHours: EXPIRY_HOURS, autoExpiryDays: AUTO_EXPIRY_DAYS, settings: await getSettings(schoolId) };
        });
    }

    // For the reminder on the admin dashboard.
    async function status(schoolId) {
        return runWithSchool(schoolId, async () => {
            await expireOld(schoolId);
            const ready = (await query(`SELECT id, kind, created_at, expires_at FROM school_exports
                WHERE school_id = @s AND status = 'ready' AND kind <> 'manual' AND download_count = 0
                ORDER BY created_at DESC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY`, { s: [sql.Int, schoolId] })).recordset[0] || null;
            const last = await lastDownload(schoolId);
            const days = last ? Math.floor((now().getTime() - new Date(last.last_downloaded_at).getTime()) / 86400000) : null;
            return { readyAutomatic: ready, lastDownloadAt: last ? last.last_downloaded_at : null, daysSinceDownload: days };
        });
    }

    async function saveSettings({ schoolId, admin, monthly, termEnds }) {
        if (typeof monthly !== 'boolean') throw fail(422, 'Choose whether to prepare a monthly export.', 'monthly');
        const dates = formatTermEnds(parseTermEnds(termEnds));
        return runWithSchool(schoolId, async () => {
            await query(upsert('school_backup_settings', ['school_id'],
                { school_id: '@s', monthly: '@monthly', term_ends: '@ends', updated_by: '@by', updated_at: '@now' },
                'monthly = @monthly, term_ends = @ends, updated_by = @by, updated_at = @now'), {
                s: [sql.Int, schoolId], monthly: [sql.Bit, monthly], ends: [sql.VarChar(40), dates || null], by: [sql.Int, admin.id], now: [sql.DateTime2, now()],
            });
            return getSettings(schoolId);
        });
    }

    // Inserts the export row and queues the job; false when the database refuses it (already one waiting or running
    // for the school, or this automatic occasion already prepared).
    async function queue(schoolId, { kind, occasion = null, requestedBy = null, requestedByName = null, ip = null, password = null }) {
        const key = crypto.randomBytes(16).toString('hex');
        try {
            await query(`INSERT INTO school_exports (school_id, kind, occasion, requested_by, requested_by_name, request_ip, status, encrypted, file_key, created_at)
                VALUES (@s, @kind, @occasion, @by, @name, @ip, 'queued', @enc, @key, @now)`, {
                s: [sql.Int, schoolId], kind: [sql.VarChar(10), kind], occasion: [sql.VarChar(40), occasion], by: [sql.Int, requestedBy],
                name: [sql.NVarChar(200), requestedByName], ip: [sql.NVarChar(45), ip ? String(ip).slice(0, 45) : null],
                enc: [sql.Bit, Boolean(password)], key: [sql.Char(32), key], now: [sql.DateTime2, now()],
            });
        } catch (error) {
            if (isUniqueViolation(error)) return null;
            throw error;
        }
        const id = (await query('SELECT id FROM school_exports WHERE file_key = @key AND school_id = @s', { key: [sql.Char(32), key], s: [sql.Int, schoolId] })).recordset[0].id;
        const job = { id, key, schoolId, kind, password };
        running = running.then(() => run(job)).catch(() => {});
        return id;
    }

    async function request({ schoolId, admin, accountPassword, zipPassword, ip }) {
        if (!admin || !Number.isSafeInteger(admin.id)) throw fail(403, 'Only a school administrator can export the school data.');
        if (typeof accountPassword !== 'string' || !accountPassword) throw fail(422, 'Type your password to confirm.', 'accountPassword');
        let archivePassword = null;
        if (zipPassword !== undefined && zipPassword !== null && zipPassword !== '') {
            if (typeof zipPassword !== 'string' || !ZIP_PASSWORD.test(zipPassword)) {
                throw fail(422, 'The archive password needs 8 to 128 characters: letters without accents, digits, spaces or symbols.', 'zipPassword');
            }
            archivePassword = zipPassword;
        }
        return runWithSchool(schoolId, async () => {
            const account = (await query('SELECT id, name, password, role FROM Admins WHERE id = @id AND school_id = @s',
                { id: [sql.Int, admin.id], s: [sql.Int, schoolId] })).recordset[0];
            if (!account || String(account.role || '').trim().toLowerCase() !== 'admin') throw fail(403, 'Only a school administrator can export the school data.');
            if (!account.password || !await verifyPassword(accountPassword, account.password)) throw fail(403, 'Your password is not correct.', 'accountPassword');

            const today = (await query("SELECT COUNT(*) AS n FROM school_exports WHERE school_id = @s AND kind = 'manual' AND created_at >= @since",
                { s: [sql.Int, schoolId], since: [sql.DateTime2, new Date(now().getTime() - 86400000)] })).recordset[0].n;
            if (today >= DAILY_LIMIT) throw fail(429, `At most ${DAILY_LIMIT} exports a day. Download one of today's archives instead.`);

            const id = await queue(schoolId, { kind: 'manual', requestedBy: account.id, requestedByName: account.name || null, ip, password: archivePassword });
            if (id === null) throw fail(409, 'An export of this school is already being prepared.');
            return { id, status: 'queued', encrypted: Boolean(archivePassword) };
        });
    }

    async function setStatus(job, fields) {
        const sets = Object.keys(fields).map(k => `${k} = @${k}`).join(', ');
        const params = { id: [sql.Int, job.id], s: [sql.Int, job.schoolId] };
        const types = { status: sql.VarChar(12), error: sql.NVarChar(300), file_name: sql.NVarChar(120), file_bytes: sql.BigInt, sha256: sql.Char(64), record_count: sql.Int,
            started_at: sql.DateTime2, finished_at: sql.DateTime2, expires_at: sql.DateTime2 };
        for (const [k, v] of Object.entries(fields)) params[k] = [types[k], v];
        await runWithSchool(job.schoolId, () => query(`UPDATE school_exports SET ${sets} WHERE id = @id AND school_id = @s`, params));
    }

    async function run(job) {
        const file = path.join(directory, `${job.key}.zip`);
        const partial = `${file}.partial`;
        try {
            await setStatus(job, { status: 'running', started_at: now() });
            fs.mkdirSync(directory, { recursive: true });
            const output = fs.createWriteStream(partial, { flags: 'wx', mode: 0o600 });
            let manifest;
            try {
                manifest = await runWithoutSchool(() => exportSchool({ schoolId: job.schoolId, output, uploadDir, password: job.password, now: now() }));
            } finally {
                job.password = null; // forget it as soon as the archive is written
                output.destroy();
            }
            fs.renameSync(partial, file);
            const hash = crypto.createHash('sha256');
            for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
            const finished = now();
            const keep = job.kind === 'manual' ? EXPIRY_HOURS * 3600000 : AUTO_EXPIRY_DAYS * 86400000;
            await setStatus(job, {
                status: 'ready', file_name: archiveName(manifest.school.code, finished), file_bytes: fs.statSync(file).size, sha256: hash.digest('hex'),
                record_count: Object.values(manifest.rows).reduce((a, b) => a + b, 0), finished_at: finished,
                expires_at: new Date(finished.getTime() + keep),
            });
        } catch (error) {
            fs.rmSync(partial, { force: true });
            fs.rmSync(file, { force: true });
            await setStatus(job, { status: 'failed', error: String(error.message || error).slice(0, 300), finished_at: now() }).catch(() => {});
        }
    }

    // format 'zip' (default): the whole archive, as a file to stream. format 'excel': only the workbook with every
    // table as a sheet, read out of the archive (not offered for password-protected archives: that would hand out
    // their contents unprotected, and the password is not kept).
    async function download({ schoolId, admin, id, format = 'zip' }) {
        const exportId = Number(id);
        if (!Number.isSafeInteger(exportId) || exportId < 1) throw fail(404, 'Export not found.');
        if (!['zip', 'excel'].includes(format)) throw fail(422, 'Choose the ZIP archive or the Excel workbook.');
        return runWithSchool(schoolId, async () => {
            const row = (await query('SELECT id, status, encrypted, file_key, file_name, expires_at FROM school_exports WHERE id = @id AND school_id = @s',
                { id: [sql.Int, exportId], s: [sql.Int, schoolId] })).recordset[0];
            if (!row) throw fail(404, 'Export not found.');
            const file = fileOf(row);
            if (row.status !== 'ready' || !file || new Date(row.expires_at) <= now() || !fs.existsSync(file)) {
                throw fail(410, 'This archive is no longer available. Prepare a new export.');
            }
            let workbook = null;
            if (format === 'excel') {
                if (row.encrypted) throw fail(409, 'This export is password-protected, so only the ZIP file can be downloaded. Open it with 7-Zip: the Excel workbook is in the spreadsheets folder.');
                const entry = await readZipEntry(file, name => name.startsWith('spreadsheets/') && name.endsWith('_school_data.xlsx') && !name.slice(13).includes('/'));
                if (!entry) throw fail(410, 'This archive has no Excel workbook. Prepare a new export.');
                workbook = entry.data;
            }
            await query(`UPDATE school_exports SET download_count = download_count + 1, last_downloaded_at = @now, last_downloaded_by = @by
                WHERE id = @id AND school_id = @s`, { now: [sql.DateTime2, now()], by: [sql.Int, admin.id], id: [sql.Int, exportId], s: [sql.Int, schoolId] });
            const zipName = row.file_name || `KodoSchool_export_${exportId}.zip`;
            if (workbook) return { data: workbook, fileName: (zipName.toLowerCase().endsWith('.zip') ? zipName.slice(0, -4) : zipName) + '.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
            return { file, fileName: zipName, contentType: 'application/zip' };
        });
    }

    // Archives past their expiry are deleted; their rows become 'expired'.
    async function expireOld(schoolId) {
        const rows = (await query("SELECT id, file_key FROM school_exports WHERE school_id = @s AND status = 'ready' AND expires_at <= @now",
            { s: [sql.Int, schoolId], now: [sql.DateTime2, now()] })).recordset;
        for (const row of rows) {
            const file = fileOf(row);
            if (file) fs.rmSync(file, { force: true });
            await query("UPDATE school_exports SET status = 'expired' WHERE id = @id AND school_id = @s", { id: [sql.Int, row.id], s: [sql.Int, schoolId] });
        }
    }

    // Queues the automatic exports due today in each active school (its own time zone). One school's problem never
    // stops the others. Returns what was queued, for the logs and tests.
    async function scheduleAutomatic() {
        const queued = [];
        const schools = (await runWithoutSchool(() => query("SELECT id, timezone FROM schools WHERE status = 'active'"))).recordset;
        for (const school of schools) {
            try {
                await runWithSchool(school.id, async () => {
                    const settings = await getSettings(school.id);
                    const today = localDay(now(), school.timezone);
                    for (const due of dueOccasions({ today, monthly: settings.monthly, termEnds: settings.termEnds })) {
                        const current = (await query('SELECT id, status, finished_at FROM school_exports WHERE school_id = @s AND occasion = @o',
                            { s: [sql.Int, school.id], o: [sql.VarChar(40), due.occasion] })).recordset[0];
                        if (current) {
                            if (current.status !== 'failed') continue;
                            const failedBefore = (await query('SELECT COUNT(*) AS n FROM school_exports WHERE school_id = @s AND occasion LIKE @like',
                                { s: [sql.Int, school.id], like: [sql.VarChar(60), `${due.occasion}:failed:%`] })).recordset[0].n;
                            const waited = !current.finished_at || now().getTime() - new Date(current.finished_at).getTime() >= RETRY_AFTER_HOURS * 3600000;
                            if (failedBefore + 1 >= MAX_ATTEMPTS || !waited) continue;
                            await query("UPDATE school_exports SET occasion = @renamed WHERE id = @id AND school_id = @s AND status = 'failed'",
                                { renamed: [sql.VarChar(40), `${due.occasion}:failed:${current.id}`], id: [sql.Int, current.id], s: [sql.Int, school.id] });
                        }
                        if (due.kind === 'monthly') {
                            // the safety net: only when nobody exported the school yet this month (by hand or automatically)
                            const since = zonedMidnight(today.y, today.m, 1, school.timezone);
                            const thisMonth = (await query("SELECT COUNT(*) AS n FROM school_exports WHERE school_id = @s AND created_at >= @since AND status IN ('queued', 'running', 'ready', 'expired')",
                                { s: [sql.Int, school.id], since: [sql.DateTime2, since] })).recordset[0].n;
                            if (thisMonth) continue;
                        }
                        const id = await queue(school.id, { kind: due.kind, occasion: due.occasion, requestedByName: due.kind === 'term' ? 'Automatic (end of term)' : 'Automatic (monthly)' });
                        if (id !== null) queued.push({ schoolId: school.id, id, ...due });
                    }
                });
            } catch { /* next school */ }
        }
        return queued;
    }

    // Every hour: expired archives are deleted and due automatic exports queued. On server start (startup: true)
    // also: exports cut off by the restart are marked failed, and leftover files no ready export refers to are
    // removed (nothing is running at that moment; the hourly pass never touches a running export's file).
    async function maintain({ startup = false } = {}) {
        const schools = (await runWithoutSchool(() => query('SELECT id FROM schools'))).recordset.map(r => r.id);
        const keep = new Set();
        for (const schoolId of schools) {
            await runWithSchool(schoolId, async () => {
                await expireOld(schoolId);
                if (!startup) return;
                const stuck = (await query("SELECT id FROM school_exports WHERE school_id = @s AND status IN ('queued', 'running')", { s: [sql.Int, schoolId] })).recordset;
                for (const row of stuck) await setStatus({ id: row.id, schoolId }, { status: 'failed', error: 'Interrupted by a server restart. Prepare a new export.', finished_at: now() });
                for (const row of (await query("SELECT file_key FROM school_exports WHERE school_id = @s AND status = 'ready'", { s: [sql.Int, schoolId] })).recordset) {
                    keep.add(String(row.file_key).trim());
                }
            });
        }
        if (startup && fs.existsSync(directory)) {
            for (const name of fs.readdirSync(directory)) {
                const match = /^([a-f0-9]{32})\.zip(\.partial)?$/.exec(name);
                if (match && (match[2] || !keep.has(match[1]))) fs.rmSync(path.join(directory, name), { force: true });
            }
        }
        return scheduleAutomatic();
    }

    return { history, status, request, download, getSettings, saveSettings, scheduleAutomatic, maintain, idle: () => running, fileOf };
}

// The server's single instance (server.js starts its maintenance).
let shared = null;
function exportJobs() {
    if (!shared) shared = createExportJobs({ uploadDir: require('../../middlewares/upload').UPLOAD_DIR });
    return shared;
}

module.exports = {
    createExportJobs, exportJobs, exportDirectory, parseTermEnds, formatTermEnds, localDay, zonedMidnight, dueOccasions,
    EXPIRY_HOURS, AUTO_EXPIRY_DAYS, DAILY_LIMIT, TERM_WINDOW_DAYS, RETRY_AFTER_HOURS, MAX_ATTEMPTS, DEFAULT_TERM_ENDS, ZIP_PASSWORD,
};
