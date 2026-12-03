// A PostgreSQL driver with the parts of the `mssql` API that KodoSchool uses, so models keep their
// `request.input('x', sql.Int, v).query('... @x ...')` style while the SQL text is converted to PostgreSQL.
//
// What it does for every query:
//   - named parameters: @name becomes $1, $2 … (never inside strings, quoted names, comments or $$ blocks);
//     inputs declared as a number, date, boolean or uuid type are cast (@id with sql.Int becomes $1::int);
//     text inputs stay untyped so they adapt to the column (CITEXT columns keep ignoring case);
//   - several statements separated by ; run one after the other on the same connection, giving
//     `recordsets` and `rowsAffected` like SQL Server batches;
//   - the school of the request (utils/tenant.js) is set first as app.school_id on that connection,
//     '' when none, so row-level security (migration 024) and school_id defaults (021) apply;
//   - results come back like mssql: NUMERIC and BIGINT (count(*) included) as numbers, DATE as a Date at
//     UTC midnight;
//   - errors carry the SQL Server error number the code checks (err.number): 2627 duplicate key,
//     547 constraint, 1205 deadlock / serialization failure, 208 missing table, 207 missing column,
//     and 50000 + n for RAISE ... USING ERRCODE = 'KDnnn' (the PostgreSQL form of THROW 50nnn).
const pg = require('pg');

// ---------------------------------------------------------------- types
// A type can be passed as sql.Int or called as sql.NVarChar(100); both carry the same cast.
function makeType(name, cast = null) {
    const type = (...args) => ({ type, args });
    Object.defineProperties(type, { typeName: { value: name }, cast: { value: cast } });
    return type;
}
const TYPES = {
    Int: makeType('Int', 'int'),
    BigInt: makeType('BigInt', 'bigint'),
    SmallInt: makeType('SmallInt', 'smallint'),
    TinyInt: makeType('TinyInt', 'smallint'),
    Bit: makeType('Bit', 'boolean'),
    Decimal: makeType('Decimal', 'numeric'),
    Numeric: makeType('Numeric', 'numeric'),
    Money: makeType('Money', 'numeric'),
    Float: makeType('Float', 'float8'),
    Real: makeType('Real', 'float4'),
    Date: makeType('Date', 'date'),
    DateTime: makeType('DateTime', 'timestamptz'),
    DateTime2: makeType('DateTime2', 'timestamptz'),
    DateTimeOffset: makeType('DateTimeOffset', 'timestamptz'),
    UniqueIdentifier: makeType('UniqueIdentifier', 'uuid'),
    Binary: makeType('Binary', 'bytea'),
    VarBinary: makeType('VarBinary', 'bytea'),
    // Text stays untyped (see the header).
    Char: makeType('Char'),
    NChar: makeType('NChar'),
    VarChar: makeType('VarChar'),
    NVarChar: makeType('NVarChar'),
    Text: makeType('Text'),
    NText: makeType('NText'),
};
const typeOf = declared => (declared && declared.type) || declared || null;

const ISOLATION_LEVEL = { READ_UNCOMMITTED: 1, READ_COMMITTED: 2, REPEATABLE_READ: 3, SERIALIZABLE: 4, SNAPSHOT: 5 };
const ISOLATION_SQL = {
    1: 'READ UNCOMMITTED', 2: 'READ COMMITTED', 3: 'REPEATABLE READ', 4: 'SERIALIZABLE',
    5: 'REPEATABLE READ', // PostgreSQL's REPEATABLE READ is snapshot isolation
};

const pad = n => String(n).padStart(2, '0');
// mssql sends Date values for DATE inputs as their UTC calendar day.
const utcDay = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

function toParameterValue(type, value) {
    if (value === undefined || value === null) return null;
    if (type === TYPES.Bit) return value === true || value === 1 || value === '1' || value === 'true';
    if (type === TYPES.Date && value instanceof Date) return utcDay(value);
    if (value instanceof Date) return value.toISOString();
    return value;
}

// ---------------------------------------------------------------- results like mssql
const OID = { INT8: 20, NUMERIC: 1700, DATE: 1082, TIMESTAMP: 1114 };
function parseBigInt(text) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
}
const RESULT_TYPES = {
    getTypeParser(oid, format) {
        if (oid === OID.INT8) return parseBigInt;
        if (oid === OID.NUMERIC) return text => parseFloat(text);
        if (oid === OID.DATE) return text => new Date(`${text}T00:00:00Z`);
        if (oid === OID.TIMESTAMP) return text => new Date(`${text.replace(' ', 'T')}Z`);
        return pg.types.getTypeParser(oid, format);
    },
};

// ---------------------------------------------------------------- errors with SQL Server numbers
const ERROR_NUMBERS = {
    23505: 2627, // unique_violation (SQL Server 2627 / 2601)
    23503: 547,  // foreign_key_violation
    23514: 547,  // check_violation
    23502: 515,  // not_null_violation
    40001: 1205, // serialization_failure (SQL Server would have waited or deadlocked)
    '40P01': 1205, // deadlock_detected
    '42P01': 208,  // undefined_table
    42703: 207,  // undefined_column
    '55P03': 1222, // lock_not_available
};
function translateError(err) {
    if (!err || typeof err !== 'object') return err;
    const custom = /^KD(\d{3})$/.exec(err.code || '');
    if (custom) err.number = 50000 + Number(custom[1]);
    else if (err.code && ERROR_NUMBERS[err.code] !== undefined) err.number = ERROR_NUMBERS[err.code];
    if (!err.precedingErrors) err.precedingErrors = [];
    return err;
}

// ---------------------------------------------------------------- SQL text: parameters and statements
const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

// Splits on top-level semicolons and replaces @name with $n (numbered per statement).
// inputs: Map name -> { type, value }
function prepareStatements(text, inputs) {
    const statements = [];
    let out = '';
    let names = [];
    const finish = () => {
        if (out.trim()) {
            statements.push({
                text: out,
                values: names.map(name => toParameterValue(typeOf(inputs.get(name).type), inputs.get(name).value)),
            });
        }
        out = '';
        names = [];
    };
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === "'" || ch === '"') {                       // 'string' or "quoted name", doubled quote escapes
            let j = i + 1;
            while (j < text.length) {
                if (text[j] === ch) { if (text[j + 1] === ch) { j += 2; continue; } break; }
                j++;
            }
            out += text.slice(i, j + 1);
            i = j + 1;
        } else if (ch === '-' && next === '-') {               // -- comment
            const end = text.indexOf('\n', i);
            const j = end === -1 ? text.length : end;
            out += text.slice(i, j);
            i = j;
        } else if (ch === '/' && next === '*') {               // /* comment */
            const end = text.indexOf('*/', i + 2);
            const j = end === -1 ? text.length : end + 2;
            out += text.slice(i, j);
            i = j;
        } else if (ch === '$' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(text.slice(i))) {   // $tag$ ... $tag$
            const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))[0];
            const end = text.indexOf(tag, i + tag.length);
            const j = end === -1 ? text.length : end + tag.length;
            out += text.slice(i, j);
            i = j;
        } else if (ch === '@' && next !== undefined && IDENT_START.test(next) && text[i - 1] !== '@') {
            let j = i + 1;
            while (j < text.length && IDENT_PART.test(text[j])) j++;
            const name = text.slice(i + 1, j);
            if (!inputs.has(name)) {
                throw Object.assign(new Error(`Query uses @${name} but no input named "${name}" was given`
                    + ' (a T-SQL variable that still needs converting?)'), { code: 'EPARAM' });
            }
            let index = names.indexOf(name);
            if (index === -1) { names.push(name); index = names.length - 1; }
            const cast = typeOf(inputs.get(name).type)?.cast;
            out += `$${index + 1}${cast ? `::${cast}` : ''}`;
            i = j;
        } else if (ch === ';') {
            finish();
            i++;
        } else {
            out += ch;
            i++;
        }
    }
    finish();
    return statements;
}

// ---------------------------------------------------------------- school context on a connection
let schoolIdProvider = () => require('../utils/tenant').optionalSchoolId();
const SCHOOL_SETTING = Symbol('kodoSchool');
const QUEUE = Symbol('kodoQueue');

// Session-level (false): a pooled request runs outside a transaction block, where a transaction-local setting
// would end with its own statement. It is set before every request, so it never leaks into the next one.
// The "already set" shortcut is only trusted inside one transaction: ROLLBACK undoes a set_config made in
// the transaction, so Transaction clears it when it ends, and pooled requests always set it again.
async function applySchool(client) {
    const id = schoolIdProvider();
    const value = id === null || id === undefined ? '' : String(Number(id));
    if (client[SCHOOL_SETTING] === value) return;
    await client.query("SELECT set_config('app.school_id', $1, false)", [value]);
    client[SCHOOL_SETTING] = value;
}

// One request's statements run back to back even if other requests share the connection (a transaction).
function exclusive(client, work) {
    const run = (client[QUEUE] || Promise.resolve()).then(work, work);
    client[QUEUE] = run.catch(() => {});
    return run;
}

async function runStatements(client, statements) {
    return exclusive(client, async () => {
        await applySchool(client);
        const recordsets = [];
        const rowsAffected = [];
        for (const statement of statements) {
            const result = await client.query(statement.text, statement.values);
            for (const r of Array.isArray(result) ? result : [result]) {
                if (r.fields && r.fields.length) recordsets.push(r.rows);
                rowsAffected.push(r.rowCount ?? 0);
            }
        }
        return { recordsets, recordset: recordsets[0], rowsAffected, output: {} };
    });
}

// ---------------------------------------------------------------- ConnectionPool, Transaction, Request
class ConnectionPool {
    // config: a postgres:// connection string, or pg.Pool options
    constructor(config) {
        const options = typeof config === 'string' ? { connectionString: config } : { ...config };
        this._options = { max: 10, ...options, types: RESULT_TYPES };
        this._pool = null;
        this._listeners = [];
        this.connected = false;
    }
    on(event, listener) {
        this._listeners.push([event, listener]);
        if (this._pool) this._pool.on(event, listener);
        return this;
    }
    async connect() {
        if (!this._pool) {
            this._pool = new pg.Pool(this._options);
            for (const [event, listener] of this._listeners) this._pool.on(event, listener);
        }
        const client = await this._pool.connect();   // fail now, not on the first query
        client.release();
        this.connected = true;
        return this;
    }
    async close() {
        if (this._pool) await this._pool.end();
        this._pool = null;
        this.connected = false;
    }
    async _acquire() {
        if (!this._pool) await this.connect();
        return this._pool.connect();
    }
    request() { return new Request(this); }
    // mssql's pool.transaction(): a new, not yet begun Transaction on this pool.
    transaction() { return new Transaction(this); }
    query(text) { return this.request().query(text); }
}

class Transaction {
    constructor(pool) {
        this._pool = pool;
        this._client = null;
    }
    async begin(isolationLevel) {
        if (this._client) throw new Error('Transaction has already begun');
        const client = await this._pool._acquire();
        delete client[SCHOOL_SETTING];
        try {
            const level = ISOLATION_SQL[isolationLevel] || ISOLATION_SQL[ISOLATION_LEVEL.READ_COMMITTED];
            await client.query(`BEGIN ISOLATION LEVEL ${level}`);
        } catch (err) {
            client.release(err);
            throw translateError(err);
        }
        this._client = client;
        return this;
    }
    async _finish(command) {
        const client = this._client;
        if (!client) throw new Error('Transaction has not begun');
        this._client = null;
        try {
            await exclusive(client, () => client.query(command));
            delete client[SCHOOL_SETTING];
            client.release();
        } catch (err) {
            delete client[SCHOOL_SETTING];
            client.release(err);
            throw translateError(err);
        }
    }
    commit() { return this._finish('COMMIT'); }
    rollback() { return this._finish('ROLLBACK'); }
    request() { return new Request(this); }
}

class Request {
    constructor(parent) {
        this._parent = parent;
        this._inputs = new Map();
    }
    input(name, typeOrValue, value) {
        if (this._inputs.has(name)) throw new Error(`The parameter name ${name} has already been declared.`);
        if (arguments.length === 2) this._inputs.set(name, { type: null, value: typeOrValue });
        else this._inputs.set(name, { type: typeOrValue, value });
        return this;
    }
    async query(text) {
        let statements;
        try {
            statements = prepareStatements(String(text), this._inputs);
        } catch (err) {
            throw translateError(err);
        }
        const parent = this._parent;
        if (parent instanceof Transaction) {
            if (!parent._client) throw new Error('Transaction has not begun');
            try { return await runStatements(parent._client, statements); } catch (err) { throw translateError(err); }
        }
        const pool = parent instanceof ConnectionPool ? parent : null;
        if (!pool) throw new Error('A Request needs a ConnectionPool or a Transaction');
        const client = await pool._acquire();
        delete client[SCHOOL_SETTING];
        let broken;
        try {
            return await runStatements(client, statements);
        } catch (err) {
            // A failed statement leaves the connection usable unless the connection itself broke.
            if (!err.code) broken = err;
            throw translateError(err);
        } finally {
            client.release(broken);
        }
    }
}

module.exports = {
    ...TYPES,
    MAX: Infinity,
    ISOLATION_LEVEL,
    ConnectionPool,
    Transaction,
    Request,
    // exposed for tests
    prepareStatements,
    translateError,
    setSchoolIdProvider(provider) { schoolIdProvider = provider; },
};
