// The few SQL forms that differ between SQL Server and PostgreSQL, so models do not repeat engine checks.
// Everything else is written once, in SQL both engines accept (migrations/postgres/README.md).
const { engine } = require('./database');

// INSERT that returns columns of the new row:
//   SQL Server  INSERT INTO t (…) OUTPUT INSERTED.a, INSERTED.b VALUES (…)
//   PostgreSQL  INSERT INTO t (…) VALUES (…) RETURNING a, b
// columns: plain column names (quoted when camelCase, e.g. '"createdAt"'), or ['*'].
function insertReturning(insert, values, columns = ['*']) {
    if (engine === 'postgres') return `${insert} ${values} RETURNING ${columns.join(', ')}`;
    return `${insert} OUTPUT ${columns.map(c => (c === '*' ? 'INSERTED.*' : `INSERTED.${c}`)).join(', ')} ${values}`;
}

// Total rows changed by every statement of a query result (DELETE / UPDATE success checks).
const rowsChanged = result => (result.rowsAffected || []).reduce((sum, n) => sum + n, 0);

module.exports = { engine, insertReturning, rowsChanged };
