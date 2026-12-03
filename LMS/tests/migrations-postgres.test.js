const { test } = require('node:test');
const assert = require('node:assert/strict');
const { migrate, migrationFiles, checksum } = require('../scripts/migratePostgres');

test('a migration has the same checksum with Windows (CRLF) and Linux (LF) line endings', () => {
    const lf = 'CREATE TABLE a (id INT);\nCREATE TABLE b (id INT);\n';
    assert.equal(checksum(lf.replace(/\n/g, '\r\n')), checksum(lf));
    assert.notEqual(checksum(lf), checksum(lf.replace('a (', 'c (')), 'a real change still changes it');
});

// A fake pg client: records every statement and answers the runner's catalogue questions.
function fixture({ tables = [], history = [], role = { rolsuper: false, rolbypassrls: false }, failMigration = false } = {}) {
    const calls = [];
    const client = {
        async query(text, params) {
            calls.push(text);
            if (text.includes('FROM pg_roles')) return { rows: role ? [role] : [] };
            if (text.includes('FROM pg_tables')) return { rows: tables.map(tablename => ({ tablename })) };
            if (text.includes('SELECT version, checksum')) return { rows: history };
            if (failMigration && text === 'synthetic migration') throw new Error('synthetic write failure');
            if (params && text.includes('INSERT INTO schema_migrations')) calls.push(`ledger:${params[0]}`);
            return { rows: [] };
        },
    };
    return { calls, client };
}
const file = { name: '001_synthetic.sql', text: 'synthetic migration', checksum: 'synthetic-checksum' };

test('postgres runner takes the migration lock inside its transaction', async () => {
    const f = fixture();
    await migrate(f.client, [file]);
    assert.equal(f.calls[0], 'BEGIN');
    const lock = f.calls.findIndex(s => s.includes('pg_advisory_xact_lock'));
    const firstWrite = f.calls.findIndex(s => s.includes('CREATE TABLE'));
    assert.ok(lock > 0 && lock < firstWrite);
});

test('postgres runner refuses a superuser or BYPASSRLS role before writes', async () => {
    for (const role of [{ rolsuper: true, rolbypassrls: false }, { rolsuper: false, rolbypassrls: true }, null]) {
        const f = fixture({ role });
        await assert.rejects(migrate(f.client, [file]), /not a superuser or BYPASSRLS/);
        assert.equal(f.calls.at(-1), 'ROLLBACK');
        assert.equal(f.calls.some(s => /CREATE TABLE|INSERT INTO/.test(s)), false);
    }
});

test('postgres runner refuses an existing unversioned schema before writes', async () => {
    const f = fixture({ tables: ['students'] });
    await assert.rejects(migrate(f.client, [file]), /reviewed legacy/);
    assert.equal(f.calls.at(-1), 'ROLLBACK');
    assert.equal(f.calls.some(s => /CREATE TABLE|INSERT INTO/.test(s)), false);
});

test('postgres migration and ledger commit together on an empty target', async () => {
    const f = fixture();
    assert.deepEqual(await migrate(f.client, [file]), [file.name]);
    assert.equal(f.calls.at(-1), 'COMMIT');
    assert.ok(f.calls.includes(file.text));
    assert.ok(f.calls.includes(`ledger:${file.name}`));
});

test('postgres applied migration is not repeated and checksum tampering is rejected', async () => {
    const f = fixture({ tables: ['schema_migrations'], history: [{ version: file.name, checksum: file.checksum }] });
    assert.deepEqual(await migrate(f.client, [file]), []);
    assert.equal(f.calls.includes(file.text), false);
    const bad = fixture({ tables: ['schema_migrations'], history: [{ version: file.name, checksum: 'changed' }] });
    await assert.rejects(migrate(bad.client, [file]), /checksum mismatch/);
    assert.equal(bad.calls.at(-1), 'ROLLBACK');
});

test('postgres failed migration rolls back without a ledger success', async () => {
    const f = fixture({ failMigration: true });
    await assert.rejects(migrate(f.client, [file]), /synthetic write failure/);
    assert.equal(f.calls.at(-1), 'ROLLBACK');
    assert.equal(f.calls.some(s => s.startsWith('ledger:')), false);
});

test('every SQL Server migration has a PostgreSQL counterpart with the same name', () => {
    const sqlServer = migrationFiles(require('node:path').join(__dirname, '../migrations')).map(f => f.name);
    const postgres = migrationFiles().map(f => f.name);
    assert.deepEqual(postgres, sqlServer);
});

test('postgres baseline foreign-key parents are created before their children', () => {
    const [baseline] = migrationFiles();
    const seen = new Set();
    for (const table of baseline.text.matchAll(/CREATE TABLE (\w+)\s*\(([\s\S]*?)\n\);/g)) {
        for (const fk of table[2].matchAll(/REFERENCES (\w+)\(/g)) {
            assert.ok(seen.has(fk[1]), `${table[1]} references unavailable ${fk[1]}`);
        }
        seen.add(table[1]);
    }
    assert.equal(seen.size, 23);
});
