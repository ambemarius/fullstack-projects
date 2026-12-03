// PostgreSQL migration runner: applies migrations/postgres/NNN_name.sql in order, once each.
// Same rules as scripts/migrate.js (SQL Server):
//   - every pending migration and its ledger row commit together, or nothing is applied;
//   - an existing database without a ledger is refused (never guess what is already there);
//   - applied migrations are checked by name and checksum, so an edited migration is refused;
//   - only one runner at a time (transaction-level advisory lock).
// PostgreSQL-specific: refuses to run as a superuser or a role with BYPASSRLS. Those roles ignore
// row-level security, and tables they create would not be owned by the app role
// (see migrations/postgres/README.md).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_DIRECTORY = path.join(__dirname, '../migrations/postgres');
// Any fixed 64-bit number works; it only has to be the same for every runner of this schema.
const MIGRATION_LOCK_KEY = '7243155520470118401';

// The checksum ignores line endings: git checks files out with CRLF on Windows and LF on Linux,
// and the same migration must be recognised on both.
function checksum(text) {
    return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

function migrationFiles(directory = DEFAULT_DIRECTORY) {
    return fs.readdirSync(directory).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort().map(name => {
        const text = fs.readFileSync(path.join(directory, name), 'utf8');
        return { name, text, checksum: checksum(text) };
    });
}

// client: a connected pg Client (or pooled client). The caller connects and releases it.
async function migrate(client, files = migrationFiles()) {
    await client.query('BEGIN');
    try {
        await client.query("SET LOCAL lock_timeout = '10s'");
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
        // Migrations see every school's rows (row-level security lets "no school" through).
        await client.query("SELECT set_config('app.school_id', '', true)");

        const role = (await client.query(
            'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
        if (!role || role.rolsuper || role.rolbypassrls) {
            throw new Error('Run migrations as the app role, not a superuser or BYPASSRLS role (see migrations/postgres/README.md)');
        }

        const tables = (await client.query(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map(row => row.tablename);
        const hasLedger = tables.includes('schema_migrations');
        if (!hasLedger && tables.length) {
            throw new Error('Existing unversioned database requires a reviewed legacy migration plan');
        }
        if (!hasLedger) await client.query(`
            CREATE TABLE schema_migrations (
                version    VARCHAR(128) NOT NULL PRIMARY KEY,
                checksum   CHAR(64)     NOT NULL,
                applied_at TIMESTAMPTZ  NOT NULL DEFAULT now()
            )
        `);

        const applied = (await client.query('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
        for (let i = 0; i < applied.length; i++) {
            if (!files[i] || files[i].name !== applied[i].version || files[i].checksum !== applied[i].checksum) {
                throw new Error('Migration history or checksum mismatch');
            }
        }

        const completed = [];
        for (const file of files.slice(applied.length)) {
            // No parameters: sent as a simple query, so a file may hold many statements and DO blocks.
            await client.query(file.text);
            await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [file.name, file.checksum]);
            completed.push(file.name);
        }
        await client.query('COMMIT');
        return completed;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    }
}

async function runWith(connectionString, check) {
    const { Client } = require('pg');
    const client = new Client({ connectionString });
    await client.connect();
    try {
        if (check) await check(client);
        return await migrate(client);
    } finally {
        await client.end();
    }
}

// The test database must be named lms_test_<something>, like the SQL Server test database.
async function assertSyntheticDatabase(client) {
    const name = (await client.query('SELECT current_database() AS name')).rows[0].name;
    if (!/^lms_test_[a-z0-9_]+$/.test(name)) throw new Error('Test database name must start with lms_test_');
}

if (require.main === module) {
    // A CLI must be given an explicit target; never default to a database by accident.
    if (process.argv.includes('--production')) {
        require('../config/environment').loadEnvironment();
        if (!process.env.DATABASE_URL) {
            console.error('DATABASE_URL is missing from config/.env (postgres://user:password@host:5432/database).');
            process.exitCode = 1;
        } else {
            runWith(process.env.DATABASE_URL)
                .then(result => console.log(result.length ? `Applied ${result.length} migration(s): ${result.join(', ')}` : 'Schema already up to date.'))
                .catch(err => { console.error(`Migration stopped: ${err.message}`); process.exitCode = 1; });
        }
    } else if (process.argv.includes('--approved-synthetic-only')) {
        const values = require('dotenv').parse(fs.readFileSync(path.join(__dirname, '../config/.env.test.local')));
        if (!values.LMS_TEST_PG_URL) {
            console.error('LMS_TEST_PG_URL is missing from config/.env.test.local.');
            process.exitCode = 1;
        } else {
            runWith(values.LMS_TEST_PG_URL, assertSyntheticDatabase)
                .then(result => console.log(`Applied ${result.length} migration(s).`))
                .catch(err => { console.error(`Migration stopped: ${err.message}`); process.exitCode = 1; });
        }
    } else {
        console.error('Usage: node scripts/migratePostgres.js --production              (DATABASE_URL in config/.env)\n'
            + '       node scripts/migratePostgres.js --approved-synthetic-only (LMS_TEST_PG_URL in config/.env.test.local)');
        process.exitCode = 1;
    }
}

module.exports = { migrate, migrationFiles, checksum, assertSyntheticDatabase };
