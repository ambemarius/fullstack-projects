const bcrypt = require('bcrypt');
const { sql, engine, pool, poolConnect } = require('../../config/database');

const SALT_ROUNDS = 12;
// SQL runs on SQL Server and PostgreSQL: camelCase columns and aliases are quoted ("firstName").
// canSignIn is selected as 0/1 (SQL Server has no boolean type, PostgreSQL's bit is not one) and made true/false here.
// Never select the password hash outside the sign-in path.
const COLUMNS = 'id, name, "firstName", "middleName", "lastName", email, phone, role, status, "createdAt", school_id, CASE WHEN password IS NULL THEN 0 ELSE 1 END AS "canSignIn"';
const INSERTED = 'INSERTED.id, INSERTED.name, INSERTED."firstName", INSERTED."middleName", INSERTED."lastName", INSERTED.email, INSERTED.phone, INSERTED.role, INSERTED.status, INSERTED."createdAt", INSERTED.school_id, 0 AS "canSignIn"';
const RETURNING = 'id, name, "firstName", "middleName", "lastName", email, phone, role, status, "createdAt", school_id, 0 AS "canSignIn"';

const withFlags = row => (row ? { ...row, canSignIn: Boolean(row.canSignIn) } : row);
const first = result => withFlags(result.recordset[0]) || null;

function buildFullName(firstName, middleName, lastName) {
    return [firstName, middleName, lastName].filter(Boolean).join(' ');
}

const AuxiliaryModel = {
    async create({ firstName, middleName, lastName, email, phone, role, status = 'pending' }) {
        await poolConnect;
        const name = buildFullName(firstName, middleName, lastName);
        const insert = 'INSERT INTO auxiliary_staff (name, "firstName", "middleName", "lastName", email, phone, role, status)';
        const values = 'VALUES (@name, @firstName, @middleName, @lastName, @email, @phone, @role, @status)';
        const result = await pool.request()
            .input('name', sql.NVarChar(255), name)
            .input('firstName', sql.NVarChar(100), firstName)
            .input('middleName', sql.NVarChar(100), middleName || null)
            .input('lastName', sql.NVarChar(100), lastName)
            .input('email', sql.NVarChar(255), email)
            .input('phone', sql.NVarChar(30), phone || null)
            .input('role', sql.NVarChar(50), role)
            .input('status', sql.NVarChar(20), status)
            .query(engine === 'postgres' ? `${insert} ${values} RETURNING ${RETURNING}` : `${insert} OUTPUT ${INSERTED} ${values}`);
        return withFlags(result.recordset[0]);
    },

    async getAll() {
        await poolConnect;
        const result = await pool.request().query(`SELECT ${COLUMNS} FROM auxiliary_staff ORDER BY name`);
        return result.recordset.map(withFlags);
    },

    async findById(id) {
        await poolConnect;
        const result = await pool.request()
            .input('id', sql.Int, id)
            .query(`SELECT ${COLUMNS} FROM auxiliary_staff WHERE id = @id`);
        return first(result);
    },

    async findByEmail(email) {
        await poolConnect;
        const result = await pool.request()
            .input('email', sql.NVarChar(255), email)
            .query(`SELECT ${COLUMNS} FROM auxiliary_staff WHERE email = @email`);
        return first(result);
    },

    // Sign-in: every account with this email in an active school (optionally one school), with its password hash.
    async findAllForLogin(email, schoolId) {
        await poolConnect;
        const result = await pool.request()
            .input('email', sql.NVarChar(255), email)
            .input('school', sql.Int, schoolId ?? null)
            .query(`SELECT ${COLUMNS}, password FROM auxiliary_staff WHERE email = @email AND school_id IN (SELECT id FROM schools WHERE status = 'active') AND (@school IS NULL OR school_id = @school)`);
        return result.recordset.map(withFlags);
    },

    async setPassword(id, password) {
        await poolConnect;
        const hash = await bcrypt.hash(password, SALT_ROUNDS);
        const result = await pool.request()
            .input('id', sql.Int, id)
            .input('password', sql.NVarChar(255), hash)
            .query(`UPDATE auxiliary_staff SET password = @password WHERE id = @id; SELECT ${COLUMNS} FROM auxiliary_staff WHERE id = @id;`);
        return first(result);
    },

    verifyPassword(plain, hash) {
        return bcrypt.compare(plain, hash);
    },

    async update(id, { firstName, middleName, lastName, email, phone, role, status }) {
        await poolConnect;
        const name = (firstName || middleName || lastName)
            ? buildFullName(firstName, middleName, lastName)
            : undefined;

        const result = await pool.request()
            .input('id', sql.Int, id)
            .input('name', sql.NVarChar(255), name)
            .input('firstName', sql.NVarChar(100), firstName)
            .input('middleName', sql.NVarChar(100), middleName)
            .input('lastName', sql.NVarChar(100), lastName)
            .input('email', sql.NVarChar(255), email)
            .input('phone', sql.NVarChar(30), phone)
            .input('role', sql.NVarChar(50), role)
            .input('status', sql.NVarChar(20), status)
            .query(`
                UPDATE auxiliary_staff
                SET name         = COALESCE(@name, name),
                    "firstName"  = COALESCE(@firstName, "firstName"),
                    "middleName" = COALESCE(@middleName, "middleName"),
                    "lastName"   = COALESCE(@lastName, "lastName"),
                    email        = COALESCE(@email, email),
                    phone        = COALESCE(@phone, phone),
                    role         = COALESCE(@role, role),
                    status       = COALESCE(@status, status)
                WHERE id = @id;
                SELECT ${COLUMNS} FROM auxiliary_staff WHERE id = @id;
            `);
        return first(result);
    },

    async setStatus(id, status) {
        await poolConnect;
        const result = await pool.request()
            .input('id', sql.Int, id)
            .input('status', sql.NVarChar(20), status)
            .query(`UPDATE auxiliary_staff SET status = @status WHERE id = @id; SELECT ${COLUMNS} FROM auxiliary_staff WHERE id = @id;`);
        return first(result);
    },

    async remove(id) {
        await poolConnect;
        await pool.request()
            .input('id', sql.Int, id)
            .query('DELETE FROM auxiliary_staff WHERE id = @id');
    }
};

module.exports = AuxiliaryModel;
