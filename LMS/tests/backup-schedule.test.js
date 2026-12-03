// Automatic school backups: the date rules in model/backup/exportJobs.js (the database part runs on both engines
// in the parity checks) and migration 029.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTermEnds, formatTermEnds, localDay, zonedMidnight, dueOccasions, TERM_WINDOW_DAYS } = require('../model/backup/exportJobs');

test('end-of-term dates are read as DD/MM, in school-year order, and wrong dates are refused with a clear message', () => {
    assert.deepEqual(parseTermEnds('31/03, 20/12,30/06'), [{ day: 20, month: 12 }, { day: 31, month: 3 }, { day: 30, month: 6 }]);
    assert.equal(formatTermEnds(parseTermEnds('15/07, 1/9, 31/08')), '01/09,15/07,31/08', 'the school year starts in September');
    assert.deepEqual(parseTermEnds(''), []);
    assert.deepEqual(parseTermEnds(['5/1']), [{ day: 5, month: 1 }]);
    assert.equal(formatTermEnds(parseTermEnds('5/1, 20/12')), '20/12,05/01');
    for (const bad of ['31/04', '29/02', '0/5', '12', '2026-12-20', 'abc', '20/13']) {
        assert.throws(() => parseTermEnds(bad), err => err.statusCode === 422 && /DD\/MM/.test(err.message), bad);
    }
    assert.throws(() => parseTermEnds('20/12, 20/12'), /twice/);
    assert.throws(() => parseTermEnds('1/1,2/2,3/3,4/4,5/5'), /at most four/);
});

test('the calendar day and midnight are those of the school\'s time zone', () => {
    // 23:30 UTC on 31 December is already 1 January in Douala (UTC+1)
    assert.deepEqual(localDay(new Date('2026-12-31T23:30:00Z'), 'Africa/Douala'), { y: 2027, m: 1, d: 1 });
    assert.deepEqual(localDay(new Date('2026-12-31T23:30:00Z'), 'UTC'), { y: 2026, m: 12, d: 31 });
    assert.deepEqual(localDay(new Date('2026-12-31T23:30:00Z'), 'Not/A_Zone'), { y: 2027, m: 1, d: 1 }, 'unknown zone: Douala');
    assert.equal(zonedMidnight(2026, 12, 1, 'Africa/Douala').toISOString(), '2026-11-30T23:00:00.000Z');
    assert.equal(zonedMidnight(2026, 12, 1, 'UTC').toISOString(), '2026-12-01T00:00:00.000Z');
});

test('due exports: end of term on the day and up to the window after it, then the monthly safety net', () => {
    const ends = parseTermEnds('20/12, 31/03, 30/06');
    assert.deepEqual(dueOccasions({ today: { y: 2026, m: 12, d: 20 }, monthly: true, termEnds: ends }),
        [{ kind: 'term', occasion: 'term:2026-12-20' }, { kind: 'monthly', occasion: 'monthly:2026-12' }]);
    assert.deepEqual(dueOccasions({ today: { y: 2026, m: 12, d: 19 }, monthly: false, termEnds: ends }), [], 'not before the date');
    // the server was off on 20 December: still prepared on 5 January, under the date of the term it belongs to
    assert.deepEqual(dueOccasions({ today: { y: 2027, m: 1, d: 5 }, monthly: false, termEnds: ends }), [{ kind: 'term', occasion: 'term:2026-12-20' }]);
    const late = new Date(Date.UTC(2026, 11, 20) + (TERM_WINDOW_DAYS + 1) * 86400000);
    assert.deepEqual(dueOccasions({ today: { y: late.getUTCFullYear(), m: late.getUTCMonth() + 1, d: late.getUTCDate() }, monthly: false, termEnds: ends }), [],
        'not long after: setting dates in February does not prepare December\'s export');
    assert.deepEqual(dueOccasions({ today: { y: 2027, m: 2, d: 14 }, monthly: true, termEnds: [] }), [{ kind: 'monthly', occasion: 'monthly:2027-02' }]);
});

test('migration 029 is additive and gives each automatic occasion a unique key, on both engines', () => {
    const code = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
    const mssql = code('migrations/029_backup_schedule.sql');
    const pg = code('migrations/postgres/029_backup_schedule.sql');
    assert.match(mssql, /CREATE UNIQUE INDEX UX_school_exports_occasion ON dbo\.school_exports \(school_id, occasion\) WHERE occasion IS NOT NULL/);
    assert.match(pg, /CREATE UNIQUE INDEX ux_school_exports_occasion ON school_exports \(school_id, occasion\) WHERE occasion IS NOT NULL/);
    assert.match(mssql, /ADD BLOCK PREDICATE security\.fn_school_rows\(school_id\) ON dbo\.school_backup_settings AFTER INSERT/);
    assert.match(pg, /CALL apply_school_isolation\('school_backup_settings'\)/);
    for (const text of [mssql, pg]) assert.doesNotMatch(text, /\b(DROP TABLE|DELETE FROM|TRUNCATE)\b/i);
});
