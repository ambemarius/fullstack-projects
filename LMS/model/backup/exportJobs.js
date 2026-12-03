// School backups requested from the Backups page (routes/backup/backupRouter.js). Runs on SQL Server and PostgreSQL.
//
//  - Only a school administrator, who types their own password again to start one.
//  - Optional ZIP password (AES-256): never stored, held in memory only while the archive is written.
//  - One export waiting or running per school (unique index), and one running at a time on the server, so a big
//    school cannot slow everyone down; at most DAILY_LIMIT requests per school per day.
//  - The archive is kept EXPIRY_HOURS, then deleted; the row stays as the record of who exported the data and when,
//    and every administrator of the school sees that history on the Backups page.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { sql, pool, poolConnect } = require('../../config/database');
const { runWithSchool, runWithoutSchool } = require('../../utils/tenant');
const { exportSchool, archiveName } = require('./schoolExport');

const EXPIRY_HOURS = 24;
const DAILY_LIMIT = 10;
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

// BIGINT read as text on both drivers (see migrations/postgres/README.md), turned into a number here.
const COLUMNS = `e.id, e.requested_by, e.requested_by_name, e.status, e.encrypted, e.file_name, CAST(e.file_bytes AS VARCHAR(20)) AS file_bytes,
    e.sha256, e.record_count, e.error, e.created_at, e.started_at, e.finished_at, e.expires_at, e.download_count, e.last_downloaded_at,
    d.name AS last_downloaded_by_name`;
const FROM = 'FROM school_exports e LEFT JOIN Admins d ON d.id = e.last_downloaded_by';
const shape = r => ({ ...r, file_bytes: r.file_bytes === null ? null : Number(r.file_bytes), encrypted: Boolean(r.encrypted) });

function createExportJobs({ uploadDir, directory = exportDirectory(), now = () => new Date(), verifyPassword = (plain, hash) => bcrypt.compare(plain, hash) } = {}) {
    let running = Promise.resolve();

    // The archive of a job, if the job id and key are safe to use as a file name.
    const fileOf = row => (row && /^[a-f0-9]{32}$/.test(String(row.file_key || '').trim()) ? path.join(directory, `${String(row.file_key).trim()}.zip`) : null);

    async function history(schoolId) {
        return runWithSchool(schoolId, async () => {
            await expireOld(schoolId);
            const rows = (await query(`SELECT ${COLUMNS} ${FROM} WHERE e.school_id = @s ORDER BY e.created_at DESC, e.id DESC OFFSET 0 ROWS FETCH NEXT 30 ROWS ONLY`,
                { s: [sql.Int, schoolId] })).recordset.map(shape);
            const last = (await query(`SELECT e.last_downloaded_at, d.name AS last_downloaded_by_name ${FROM}
                WHERE e.school_id = @s AND e.last_downloaded_at IS NOT NULL ORDER BY e.last_downloaded_at DESC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY`, { s: [sql.Int, schoolId] })).recordset[0];
            return { exports: rows, lastDownload: last || null, expiryHours: EXPIRY_HOURS };
        });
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

            const today = (await query('SELECT COUNT(*) AS n FROM school_exports WHERE school_id = @s AND created_at >= @since',
                { s: [sql.Int, schoolId], since: [sql.DateTime2, new Date(now().getTime() - 86400000)] })).recordset[0].n;
            if (today >= DAILY_LIMIT) throw fail(429, `At most ${DAILY_LIMIT} exports a day. Download one of today's archives instead.`);

            const key = crypto.randomBytes(16).toString('hex');
            let id;
            try {
                await query(`INSERT INTO school_exports (school_id, requested_by, requested_by_name, request_ip, status, encrypted, file_key, created_at)
                    VALUES (@s, @by, @name, @ip, 'queued', @enc, @key, @now)`, {
                    s: [sql.Int, schoolId], by: [sql.Int, account.id], name: [sql.NVarChar(200), account.name || null],
                    ip: [sql.NVarChar(45), ip ? String(ip).slice(0, 45) : null], enc: [sql.Bit, Boolean(archivePassword)], key: [sql.Char(32), key], now: [sql.DateTime2, now()],
                });
                id = (await query('SELECT id FROM school_exports WHERE file_key = @key AND school_id = @s', { key: [sql.Char(32), key], s: [sql.Int, schoolId] })).recordset[0].id;
            } catch (error) {
                if (error.number === 2627 || error.number === 2601) throw fail(409, 'An export of this school is already being prepared.');
                throw error;
            }
            const job = { id, key, schoolId, password: archivePassword };
            running = running.then(() => run(job)).catch(() => {});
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
            await setStatus(job, {
                status: 'ready', file_name: archiveName(manifest.school.code, finished), file_bytes: fs.statSync(file).size, sha256: hash.digest('hex'),
                record_count: Object.values(manifest.rows).reduce((a, b) => a + b, 0), finished_at: finished,
                expires_at: new Date(finished.getTime() + EXPIRY_HOURS * 3600000),
            });
        } catch (error) {
            fs.rmSync(partial, { force: true });
            fs.rmSync(file, { force: true });
            await setStatus(job, { status: 'failed', error: String(error.message || error).slice(0, 300), finished_at: now() }).catch(() => {});
        }
    }

    async function download({ schoolId, admin, id }) {
        const exportId = Number(id);
        if (!Number.isSafeInteger(exportId) || exportId < 1) throw fail(404, 'Export not found.');
        return runWithSchool(schoolId, async () => {
            const row = (await query('SELECT id, status, file_key, file_name, expires_at FROM school_exports WHERE id = @id AND school_id = @s',
                { id: [sql.Int, exportId], s: [sql.Int, schoolId] })).recordset[0];
            if (!row) throw fail(404, 'Export not found.');
            const file = fileOf(row);
            if (row.status !== 'ready' || !file || new Date(row.expires_at) <= now() || !fs.existsSync(file)) {
                throw fail(410, 'This archive is no longer available. Prepare a new export.');
            }
            await query(`UPDATE school_exports SET download_count = download_count + 1, last_downloaded_at = @now, last_downloaded_by = @by
                WHERE id = @id AND school_id = @s`, { now: [sql.DateTime2, now()], by: [sql.Int, admin.id], id: [sql.Int, exportId], s: [sql.Int, schoolId] });
            return { file, fileName: row.file_name || `KodoSchool_export_${exportId}.zip` };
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

    // Every hour: expired archives are deleted. On server start (startup: true) also: exports cut off by the restart
    // are marked failed, and leftover files no ready export refers to are removed. Nothing is running at that
    // moment; the hourly pass never touches a running export's file. Works across schools, one school at a time.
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
    }

    return { history, request, download, maintain, idle: () => running, fileOf };
}

// The server's single instance (server.js starts its maintenance).
let shared = null;
function exportJobs() {
    if (!shared) shared = createExportJobs({ uploadDir: require('../../middlewares/upload').UPLOAD_DIR });
    return shared;
}

module.exports = { createExportJobs, exportJobs, exportDirectory, EXPIRY_HOURS, DAILY_LIMIT, ZIP_PASSWORD };
