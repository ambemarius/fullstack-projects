// config/sqlDialect.js: the few SQL forms that differ between SQL Server and PostgreSQL.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Loads sqlDialect as it would be with DB_ENGINE set to the given engine.
function dialectFor(engine) {
    const saved = process.env.DB_ENGINE;
    const modules = ['../config/database', '../config/sqlDialect'].map(m => require.resolve(path.join(__dirname, m)));
    const cached = modules.map(m => require.cache[m]);
    modules.forEach(m => delete require.cache[m]);
    process.env.DB_ENGINE = engine;
    try {
        return require('../config/sqlDialect');
    } finally {
        if (saved === undefined) delete process.env.DB_ENGINE; else process.env.DB_ENGINE = saved;
        modules.forEach((m, i) => { if (cached[i]) require.cache[m] = cached[i]; else delete require.cache[m]; });
    }
}
const squash = s => s.replace(/\s+/g, ' ').trim();
const values = { school_id: '@school', card_template: '@template', updated_by: '@actor' };

test('upsert on SQL Server is a MERGE with HOLDLOCK keyed on the given columns', () => {
    const { upsert } = dialectFor('mssql');
    const text = squash(upsert('report_card_settings', ['school_id'], values, 'card_template = @template, updated_at = @now'));
    assert.match(text, /^MERGE report_card_settings WITH \(HOLDLOCK\) AS t /);
    assert.match(text, /USING \(SELECT @school AS school_id\) AS s ON t\.school_id = s\.school_id/);
    assert.match(text, /WHEN MATCHED THEN UPDATE SET card_template = @template, updated_at = @now/);
    assert.match(text, /WHEN NOT MATCHED THEN INSERT \(school_id, card_template, updated_by\) VALUES \(@school, @template, @actor\);$/);
});

test('upsert on PostgreSQL is INSERT … ON CONFLICT … DO UPDATE', () => {
    const { upsert } = dialectFor('postgres');
    assert.equal(squash(upsert('report_card_terms', ['school_id', 'academic_year_id', 'term'],
        { school_id: '@school', academic_year_id: '@year', term: '@term', reopening_date: '@date' }, 'reopening_date = @date')),
    'INSERT INTO report_card_terms (school_id, academic_year_id, term, reopening_date) VALUES (@school, @year, @term, @date) '
        + 'ON CONFLICT (school_id, academic_year_id, term) DO UPDATE SET reopening_date = @date');
});

test('row locks: a table hint on SQL Server, FOR UPDATE on PostgreSQL', () => {
    const lock = d => `SELECT id FROM staff_duties ${d.UPDLOCK} WHERE id = @id ${d.FOR_UPDATE}`.replace(/\s+/g, ' ').trim();
    assert.equal(lock(dialectFor('mssql')), 'SELECT id FROM staff_duties WITH (UPDLOCK) WHERE id = @id');
    assert.equal(lock(dialectFor('postgres')), 'SELECT id FROM staff_duties WHERE id = @id FOR UPDATE');
});

test('insertReturning and rowsChanged', () => {
    assert.equal(squash(dialectFor('mssql').insertReturning('INSERT INTO t (a)', 'VALUES (@a)', ['id', '"createdAt"'])),
        'INSERT INTO t (a) OUTPUT INSERTED.id, INSERTED."createdAt" VALUES (@a)');
    assert.equal(dialectFor('postgres').insertReturning('INSERT INTO t (a)', 'VALUES (@a)'), 'INSERT INTO t (a) VALUES (@a) RETURNING *');
    assert.equal(dialectFor('mssql').rowsChanged({ rowsAffected: [1, 0, 2] }), 3);
});
