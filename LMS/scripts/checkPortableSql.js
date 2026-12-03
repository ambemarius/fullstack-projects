// Finds SQL in JavaScript files that will not run on PostgreSQL (see migrations/postgres/README.md).
//   node scripts/checkPortableSql.js [files or folders…]     default: model routes controllers services utils middlewares app
//   --summary   one line per file (count only), most problems first
// Exit code 1 when a problem is found, so a converted module can be kept clean.
//
// It looks inside string and template literals that contain SQL, and reports:
//   - camelCase columns written without double quotes (PostgreSQL would read firstName as firstname);
//   - boolean columns compared with 0 / 1 (use a sql.Bit input such as @yes / @no);
//   - T-SQL that has no PostgreSQL meaning: TOP, GETDATE, SYSUTCDATETIME, ISNULL, CONVERT, DATEADD, APPLY,
//     IF EXISTS, DECLARE, THROW, MERGE, lock hints, SCOPE_IDENTITY, NEWID, LEN, @@ROWCOUNT, dbo.;
//   - OUTPUT INSERTED / DELETED in a file with no RETURNING (no PostgreSQL branch).
// "portable-sql: ignore" marks SQL Server-only code kept on purpose: on a source line it skips that line; inside
// an SQL string (as a -- comment) it skips the whole string.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_TARGETS = ['model', 'routes', 'controllers', 'services', 'utils', 'middlewares', 'app'];

// Column names from the PostgreSQL schema: quoted camelCase names, and BOOLEAN columns.
function schemaNames() {
    const dir = path.join(ROOT, 'migrations/postgres');
    const text = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const camel = new Set([...text.matchAll(/"([a-z]+[A-Z][A-Za-z0-9]*)"/g)].map(m => m[1]));
    const booleans = new Set();
    for (const m of text.matchAll(/^\s*(?:ADD COLUMN\s+)?("?)([A-Za-z_][A-Za-z0-9_]*)\1\s+BOOLEAN\b/gm)) booleans.add(m[2]);
    return { camel, booleans };
}

const TSQL = [
    [/\bTOP\s*\(?\s*(\d+|@)/i, 'TOP: use ORDER BY … OFFSET 0 ROWS FETCH NEXT n ROWS ONLY'],
    [/\bGETDATE\s*\(|\bSYSUTCDATETIME\s*\(|\bSYSDATETIME\s*\(/i, 'GETDATE/SYSUTCDATETIME: pass the time from JS (sql.DateTime2, new Date()) or use a column default'],
    [/\bISNULL\s*\(/i, 'ISNULL(): use COALESCE()'],
    [/\bCONVERT\s*\(/i, 'CONVERT(): use CAST(), or format in JS'],
    [/\bDATEADD\s*\(|\bDATEDIFF\s*\(|\bDATEPART\s*\(|\bEOMONTH\s*\(/i, 'DATEADD/DATEDIFF: compute the date in JS and pass it'],
    [/\b(CROSS|OUTER)\s+APPLY\b/i, 'APPLY: use a LEFT JOIN on a grouped subquery or ROW_NUMBER()'],
    [/\bIF\s+(NOT\s+)?EXISTS\b/i, 'IF EXISTS: use INSERT … SELECT … WHERE NOT EXISTS, or do the test in JS'],
    [/\bDECLARE\s+@/i, 'DECLARE @var: T-SQL variables do not exist in PostgreSQL'],
    [/\bTHROW\s+\d/i, "THROW: RAISE EXCEPTION '…' USING ERRCODE = 'KDnnn' (in a DO block or function)"],
    [/\bMERGE\s+(INTO\s+)?[\w.]+\s/i, 'MERGE: use INSERT … ON CONFLICT on PostgreSQL'],
    [/\bWITH\s*\(\s*(UPDLOCK|HOLDLOCK|ROWLOCK|NOLOCK|READPAST|TABLOCK)/i, 'lock hint: use SELECT … FOR UPDATE on PostgreSQL'],
    [/\bSCOPE_IDENTITY\s*\(/i, 'SCOPE_IDENTITY(): use OUTPUT INSERTED / RETURNING'],
    [/\bNEWID\s*\(/i, 'NEWID(): generate the id in JS (crypto.randomUUID())'],
    [/\bLEN\s*\(/i, 'LEN(): use LENGTH() on PostgreSQL / LEN on SQL Server (differs): compute in JS'],
    [/@@ROWCOUNT|@@IDENTITY/i, '@@ROWCOUNT: use rowsAffected in JS'],
    [/\bdbo\./i, 'dbo.: leave the schema out (PostgreSQL has no dbo schema)'],
    [/\bsys\.(tables|columns|indexes|objects|foreign_keys|check_constraints|key_constraints|default_constraints|security_policies|security_predicates|triggers|schemas)\b/i, 'sys. catalog: SQL Server only'],
];

const SQL_HINT = /\b(SELECT|INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|MERGE|EXEC|CASE\s+WHEN|LEFT\s+JOIN|INNER\s+JOIN|ORDER\s+BY|GROUP\s+BY|WHERE)\b/i;
// A bare column list kept in a constant, such as 'id, name, firstName, lastName'.
const COLUMN_LIST = /^\s*[\w."]+(\s+AS\s+[\w"]+)?(\s*,\s*[\w."]+(\s+AS\s+[\w"]+)?)+\s*,?\s*$/i;
const looksLikeSql = text => SQL_HINT.test(text) || COLUMN_LIST.test(text.replace(/\s+/g, ' '));

// String and template literals of a JS file, with their line numbers (template ${…} parts blanked out).
function literals(source) {
    const out = [];
    let i = 0, line = 1;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\n') { line++; i++; continue; }
        if (ch === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
        if (ch === '/' && source[i + 1] === '*') { const end = source.indexOf('*/', i + 2); const stop = end < 0 ? source.length : end + 2; line += (source.slice(i, stop).match(/\n/g) || []).length; i = stop; continue; }
        if (ch === "'" || ch === '"' || ch === '`') {
            const startLine = line;
            let j = i + 1, text = '', depth = 0;
            while (j < source.length) {
                const c = source[j];
                if (c === '\\') { text += source.slice(j, j + 2); j += 2; continue; }
                if (ch === '`' && c === '$' && source[j + 1] === '{' && depth === 0) { depth = 1; j += 2; text += ' '; continue; }
                if (depth > 0) { if (c === '{') depth++; else if (c === '}') depth--; if (c === '\n') { line++; text += '\n'; } j++; continue; }
                if (c === ch) break;
                if (c === '\n') { if (ch !== '`') break; line++; }
                text += c;
                j++;
            }
            out.push({ text, line: startLine });
            i = j + 1;
            continue;
        }
        i++;
    }
    return out;
}

function checkFile(file, names) {
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split('\n');
    const problems = [];
    const hasReturning = /\bRETURNING\b/.test(source);
    const camelRe = new RegExp(`(?<![@"\\w.$])(?:\\w+\\.)?(${[...names.camel].join('|')})\\b(?!")`, 'g');
    const boolRe = new RegExp(`(?<![@"\\w])"?(${[...names.booleans].join('|')})"?\\s*(=|<>|!=)\\s*[01]\\b`, 'g');
    const aliasKeywords = /^(AS|FROM|JOIN|INTO|UPDATE|TABLE|BY|ON|AND|OR|WHERE|SELECT|DISTINCT|SET|IN|NOT|EXISTS|THEN|ELSE|WHEN|END|CASE|IS|NULL|LIKE|VALUES|WITH|UNION|ALL|ASC|DESC)$/i;
    for (const lit of literals(source)) {
        // Lock hints are often kept in their own string ('WITH (UPDLOCK, HOLDLOCK)'), with no other SQL around them.
        if (/\b(UPDLOCK|HOLDLOCK)\b/i.test(lit.text) && !looksLikeSql(lit.text) && !(lines[lit.line - 1] || '').includes('portable-sql: ignore')) {
            problems.push({ line: lit.line, message: 'lock hint: use SELECT … FOR UPDATE on PostgreSQL' });
        }
        if (!looksLikeSql(lit.text)) continue;
        // The marker inside the SQL itself (as an SQL comment) skips that whole statement, e.g. legacy DDL.
        if (lit.text.includes('portable-sql: ignore')) continue;
        lit.text.split('\n').forEach((text, k) => {
            const lineNo = lit.line + k;
            if ((lines[lineNo - 1] || '').includes('portable-sql: ignore')) return;
            const add = message => problems.push({ line: lineNo, message });
            for (const [re, message] of TSQL) if (re.test(text)) add(message);
            if (/\bOUTPUT\s+(INSERTED|DELETED)\b/i.test(text) && !hasReturning) add('OUTPUT INSERTED/DELETED with no PostgreSQL RETURNING branch');
            for (const m of text.matchAll(camelRe)) add(`unquoted camelCase column ${m[1]}: write "${m[1]}"`);
            // Aliases too: PostgreSQL returns AS staffType as "stafftype".
            for (const m of text.matchAll(/\bAS\s+([a-z]+[A-Z][A-Za-z0-9]*)\b(?!")/g)) {
                if (!names.camel.has(m[1])) add(`unquoted camelCase alias ${m[1]}: write AS "${m[1]}"`);
            }
            // Aliases written without AS: "cs.id csId," or "t.name classMaster FROM".
            for (const m of text.matchAll(/([\w.)'"]+)\s+([a-z]+[A-Z][A-Za-z0-9]*)\b(?![".(])(?=\s*(,|$|FROM\b))/g)) {
                if (!aliasKeywords.test(m[1])) add(`unquoted camelCase alias ${m[2]} (no AS): write AS "${m[2]}"`);
            }
            for (const m of text.matchAll(boolRe)) add(`boolean ${m[1]} compared with 0/1: use a sql.Bit input (@yes / @no)`);
        });
    }
    return problems;
}

function files(targets) {
    const out = [];
    const walk = p => {
        const stat = fs.statSync(p);
        if (stat.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
        else if (p.endsWith('.js')) out.push(p);
    };
    for (const t of targets) walk(path.resolve(ROOT, t));
    return out;
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const summary = args.includes('--summary');
    const targets = args.filter(a => !a.startsWith('--'));
    const names = schemaNames();
    const report = files(targets.length ? targets : DEFAULT_TARGETS)
        .map(file => ({ file: path.relative(ROOT, file).replace(/\\/g, '/'), problems: checkFile(file, names) }))
        .filter(r => r.problems.length);
    if (summary) {
        for (const r of report.sort((a, b) => b.problems.length - a.problems.length)) console.log(`${String(r.problems.length).padStart(4)}  ${r.file}`);
    } else {
        for (const r of report) for (const p of r.problems) console.log(`${r.file}:${p.line}  ${p.message}`);
    }
    const total = report.reduce((n, r) => n + r.problems.length, 0);
    console.log(total ? `${total} problem(s) in ${report.length} file(s)` : 'No PostgreSQL problems found.');
    process.exitCode = total ? 1 : 0;
}

module.exports = { checkFile, schemaNames, literals };
