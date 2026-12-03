/**
 * Export one school's complete data as a ZIP archive (see model/backup/schoolExport.js).
 *
 *   npm run export:school -- --school DEMO [--out D:\Backups]        SQL Server (config/.env)
 *   npm run export:school:pg -- --school DEMO [--out D:\Backups]     PostgreSQL (config/.env.postgres)
 *
 * Writes KodoSchool_<CODE>_<date>.zip into --out (default ./exports). The file is written under a .partial name and
 * renamed only when complete, so an interrupted export never looks like a good one.
 */
const fs = require('node:fs');
const path = require('node:path');

function argument(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
    require('../config/environment').loadEnvironment();
    const code = argument('school');
    if (!code) throw new Error('Usage: node scripts/exportSchool.js --school <SCHOOL CODE> [--out <folder>]');
    const outDir = path.resolve(argument('out') || 'exports');
    const database = require('../config/database');
    const { sql, pool, poolConnect } = database;
    const { runWithoutSchool } = require('../utils/tenant');
    const { exportSchool, archiveName } = require('../model/backup/schoolExport');
    const { UPLOAD_DIR } = require('../middlewares/upload');

    try {
        await poolConnect;
        const school = (await runWithoutSchool(() => pool.request().input('code', sql.NVarChar(50), code)
            .query('SELECT id, code, name FROM schools WHERE UPPER(code) = UPPER(@code)'))).recordset[0];
        if (!school) throw new Error(`No school with the code ${code}.`);

        fs.mkdirSync(outDir, { recursive: true });
        const now = new Date();
        const file = path.join(outDir, archiveName(school.code, now));
        const partial = `${file}.partial`;
        const output = fs.createWriteStream(partial, { flags: 'wx', mode: 0o600 });
        let manifest;
        try {
            manifest = await exportSchool({ schoolId: school.id, output, uploadDir: UPLOAD_DIR, now, log: line => console.log(`  ${line}`) });
        } catch (error) {
            output.destroy();
            fs.rmSync(partial, { force: true });
            throw error;
        }
        fs.renameSync(partial, file);
        const rows = Object.values(manifest.rows).reduce((a, b) => a + b, 0);
        console.log(`\nExported ${school.name} (${school.code}): ${rows} records, ${manifest.files.length} files in the archive.`);
        if (!manifest.consistentSnapshot) console.log('Note: no single snapshot on this database (enable ALLOW_SNAPSHOT_ISOLATION on SQL Server).');
        if (manifest.missingFiles.length) console.log(`Note: ${manifest.missingFiles.length} referenced upload(s) not found in ${UPLOAD_DIR}.`);
        console.log(file);
    } finally {
        await database.close?.();
    }
}

if (require.main === module) main().then(() => process.exit(0)).catch(error => {
    console.error(`Export failed: ${error.message}`);
    process.exit(1);
});

module.exports = { main };
