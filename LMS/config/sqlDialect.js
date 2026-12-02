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

// Insert a row, or update it when its key already exists (one statement, safe under concurrency):
//   SQL Server  MERGE t WITH (HOLDLOCK) USING (SELECT <key values>) … WHEN MATCHED THEN UPDATE … WHEN NOT MATCHED THEN INSERT …
//   PostgreSQL  INSERT INTO t (…) VALUES (…) ON CONFLICT (<key columns>) DO UPDATE SET …   (needs a unique key on them)
// values: { column: sql expression } in insert order, keys included, e.g. { school_id: '@school', card_template: '@template' }
// keys: the key columns; update: the SET list used when the row exists, e.g. 'card_template = @template, updated_at = @now'
function upsert(table, keys, values, update) {
    const columns = Object.keys(values);
    const list = columns.map(c => values[c]).join(', ');
    if (engine === 'postgres') {
        return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${list}) ON CONFLICT (${keys.join(', ')}) DO UPDATE SET ${update}`;
    }
    return `MERGE ${table} WITH (HOLDLOCK) AS t -- portable-sql: ignore (SQL Server branch)
        USING (SELECT ${keys.map(k => `${values[k]} AS ${k}`).join(', ')}) AS s
        ON ${keys.map(k => `t.${k} = s.${k}`).join(' AND ')}
        WHEN MATCHED THEN UPDATE SET ${update}
        WHEN NOT MATCHED THEN INSERT (${columns.join(', ')}) VALUES (${list});`;
}

// Lock the rows a transaction reads so another one cannot change them first:
//   SQL Server  SELECT … FROM t ${UPDLOCK} WHERE …            (table hint after the table name)
//   PostgreSQL  SELECT … FROM t WHERE … ${FOR_UPDATE}          (clause at the end of the SELECT)
// Use both in the same statement; each is empty on the other engine.
const UPDLOCK = engine === 'postgres' ? '' : 'WITH (UPDLOCK)'; // portable-sql: ignore (SQL Server branch)
const FOR_UPDATE = engine === 'postgres' ? 'FOR UPDATE' : '';

// Total rows changed by every statement of a query result (DELETE / UPDATE success checks).
const rowsChanged = result => (result.rowsAffected || []).reduce((sum, n) => sum + n, 0);

module.exports = { engine, insertReturning, upsert, rowsChanged, UPDLOCK, FOR_UPDATE };
