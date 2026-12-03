// Saving a batch of marks is all or nothing: controllers/academic/marksCtrl.js opens a transaction and passes it
// to SubjectScore.upsertScore. Every statement of upsertScore must run on that transaction, in the positional form
// the controller uses (…, actorId, { transaction }) as well as the object form. (The positional form used to drop
// the transaction, so each mark was saved on its own and a failed batch left the earlier marks saved.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../config/database');
const SubjectScore = require('../model/Academic/subjectScore');

function recordRequests(t, results) {
    const parents = [];
    let call = 0;
    class FakeRequest {
        constructor(parent) { parents.push(parent); }
        input() { return this; }
        async query() { return results[call++] || { recordset: [], rowsAffected: [1] }; }
    }
    t.mock.property(db.sql, 'Request', FakeRequest);
    return parents;
}

test('positional upsertScore runs every statement on the given transaction', async t => {
    const transaction = { name: 'caller transaction' };
    // existing mark 10, new mark 12: select, update, history insert
    const parents = recordRequests(t, [{ recordset: [{ id: 7, score: 10 }] }, { rowsAffected: [1] }, { rowsAffected: [1] }]);
    const saved = await SubjectScore.upsertScore(3, 11, 5, 'First', 1, 12, 20, 9, { transaction });
    assert.equal(saved, true);
    assert.equal(parents.length, 3, 'select, update and history insert');
    assert.ok(parents.every(p => p === transaction), 'no statement may leave the transaction');
});

test('object-form upsertScore runs every statement on the given transaction', async t => {
    const transaction = { name: 'caller transaction' };
    // no mark yet: select, insert, history insert
    const parents = recordRequests(t, [{ recordset: [] }, { rowsAffected: [1] }, { rowsAffected: [1] }]);
    await SubjectScore.upsertScore({ studentId: 3, classSubjectId: 11, academicYearId: 5, term: 'First', sequence: 2, score: 15, maxScore: 20, actorId: 9 }, { transaction });
    assert.equal(parents.length, 3);
    assert.ok(parents.every(p => p === transaction));
});

test('an unchanged mark (at two decimals) adds no history row', async t => {
    const transaction = {};
    const parents = recordRequests(t, [{ recordset: [{ id: 7, score: 12 }] }, { rowsAffected: [1] }]);
    await SubjectScore.upsertScore(3, 11, 5, 'First', 1, 12.004, 20, 9, { transaction });
    assert.equal(parents.length, 2, 'select and update only');
});
