const { test } = require('node:test');
const assert = require('node:assert/strict');
const sql = require('../config/postgresCompat');

const inputs = entries => new Map(Object.entries(entries).map(([name, [type, value]]) => [name, { type, value }]));

test('named parameters become numbered, typed placeholders', () => {
    const [s] = sql.prepareStatements('SELECT * FROM students WHERE school_id = @school AND matricule = @m',
        inputs({ school: [sql.Int, 4], m: [sql.NVarChar(50), 'STU1'] }));
    assert.equal(s.text, 'SELECT * FROM students WHERE school_id = $1::int AND matricule = $2');
    assert.deepEqual(s.values, [4, 'STU1']);
});

test('a parameter used twice gets one placeholder', () => {
    const [s] = sql.prepareStatements('SELECT @y AS a, @y AS b', inputs({ y: [sql.Int, 7] }));
    assert.equal(s.text, 'SELECT $1::int AS a, $1::int AS b');
    assert.deepEqual(s.values, [7]);
});

test('@ inside strings, quoted names, comments and $$ blocks is left alone', () => {
    const text = `SELECT 'mail@school.cm' AS e, "a@b" AS q -- @nothing\n/* @nope */ FROM t WHERE id = @id; DO $$ BEGIN RAISE NOTICE '@x'; END $$`;
    const statements = sql.prepareStatements(text, inputs({ id: [sql.Int, 1] }));
    assert.equal(statements.length, 2);
    assert.match(statements[0].text, /'mail@school\.cm'.*"a@b".*-- @nothing\n\/\* @nope \*\/ FROM t WHERE id = \$1::int$/s);
    assert.equal(statements[1].text.trim(), "DO $$ BEGIN RAISE NOTICE '@x'; END $$");
    assert.deepEqual(statements[1].values, []);
});

test('statements split on top-level semicolons, each numbered from $1', () => {
    const statements = sql.prepareStatements('UPDATE a SET x = @v WHERE id = @id; SELECT @id AS id; ;',
        inputs({ v: [sql.NVarChar, 'z'], id: [sql.Int, 3] }));
    assert.deepEqual(statements.map(s => s.text.trim()), ['UPDATE a SET x = $1 WHERE id = $2::int', 'SELECT $1::int AS id']);
    assert.deepEqual(statements.map(s => s.values), [['z', 3], [3]]);
});

test("doubled quotes inside a string do not end it", () => {
    const [s] = sql.prepareStatements("SELECT 'it''s @not; a param' AS t, @p AS p", inputs({ p: [sql.Int, 1] }));
    assert.equal(s.text, "SELECT 'it''s @not; a param' AS t, $1::int AS p");
});

test('an undeclared @name is refused (leftover T-SQL variable)', () => {
    assert.throws(() => sql.prepareStatements('DECLARE @n INT; SELECT @n', new Map()), /no input named "n"/);
});

test('@@ROWCOUNT is not treated as a parameter', () => {
    const [s] = sql.prepareStatements('SELECT @@ROWCOUNT', new Map());
    assert.equal(s.text, 'SELECT @@ROWCOUNT');
});

test('values are converted like mssql sends them', () => {
    const [s] = sql.prepareStatements('SELECT @b1, @b0, @d, @t, @n, @u',
        inputs({
            b1: [sql.Bit, 1], b0: [sql.Bit, 0], d: [sql.Date, new Date(Date.UTC(2026, 11, 2, 23, 30))],
            t: [sql.DateTime2, new Date(Date.UTC(2026, 0, 1, 8))], n: [sql.Int, undefined], u: [sql.UniqueIdentifier, 'abc'],
        }));
    assert.equal(s.text, 'SELECT $1::boolean, $2::boolean, $3::date, $4::timestamptz, $5::int, $6::uuid');
    assert.deepEqual(s.values, [true, false, '2026-12-02', '2026-01-01T08:00:00.000Z', null, 'abc']);
});

test('PostgreSQL errors carry the SQL Server numbers the code checks', () => {
    const number = code => sql.translateError(Object.assign(new Error('x'), { code })).number;
    assert.equal(number('23505'), 2627);
    assert.equal(number('23503'), 547);
    assert.equal(number('23514'), 547);
    assert.equal(number('40001'), 1205);
    assert.equal(number('40P01'), 1205);
    assert.equal(number('42P01'), 208);
    assert.equal(number('42703'), 207);
    assert.equal(number('KD041'), 50041);
    assert.equal(number('KD131'), 50131);
    assert.deepEqual(sql.translateError(new Error('y')).precedingErrors, []);
});

test('types work used directly or called with a length', () => {
    assert.equal(sql.NVarChar(100).type, sql.NVarChar);
    assert.equal(sql.Decimal(5, 2).type.cast, 'numeric');
    assert.equal(sql.Int.cast, 'int');
    assert.equal(sql.NVarChar.cast, null);
});

test('pool.transaction() gives a new Transaction on that pool, like mssql', () => {
    const pool = new sql.ConnectionPool('postgres://unused');
    const tx = pool.transaction();
    assert.ok(tx instanceof sql.Transaction);
    assert.notEqual(pool.transaction(), tx, 'a new one each time');
});

test('a parameter cannot be declared twice', () => {
    const request = new sql.Request(new sql.ConnectionPool('postgres://unused'));
    request.input('a', sql.Int, 1);
    assert.throws(() => request.input('a', sql.Int, 2), /already been declared/);
});
