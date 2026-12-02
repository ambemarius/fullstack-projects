const { sql, pool, poolConnect } = require('../../config/database');
// SQL runs on SQL Server and PostgreSQL: camelCase columns and aliases are quoted, flags compared with sql.Bit inputs.

async function requestFor(transaction) {
    if (transaction) return new sql.Request(transaction);
    await poolConnect;
    return pool.request();
}

// The key of one mark: student, class subject, year, term and sequence.
function keyInputs(request, row) {
    return request
        .input('studentId', sql.Int, row.studentId)
        .input('classSubjectId', sql.Int, row.classSubjectId)
        .input('academicYearId', sql.Int, row.academicYearId)
        .input('term', sql.NVarChar(10), row.term)
        .input('sequence', sql.TinyInt, row.sequence);
}
const KEY = `student_id = @studentId AND class_subject_id = @classSubjectId
             AND academic_year_id = @academicYearId AND term = @term AND sequence = @sequence`;

const SubjectScoreModel = {
    // Get scores for one class-subject-term-sequence
    async getScores(classSubjectId, academicYearId, term, sequence) {
        await poolConnect;
        const result = await pool.request()
            .input('classSubjectId', sql.Int, classSubjectId)
            .input('academicYearId', sql.Int, academicYearId)
            .input('term', sql.NVarChar(10), term)
            .input('sequence', sql.TinyInt, sequence)
            .query(`
                SELECT ss.id, ss.student_id, ss.score, ss.max_score
                FROM subject_scores ss
                WHERE ss.class_subject_id = @classSubjectId
                  AND ss.academic_year_id = @academicYearId
                  AND ss.term = @term
                  AND ss.sequence = @sequence
            `);
        return result.recordset;
    },

    // Upsert one mark and record the change. Accepts an object
    // ({ studentId, classSubjectId, academicYearId, term, sequence, score, maxScore, actorId, actorType }, { transaction })
    // or the older positional form (studentId, classSubjectId, academicYearId, term, sequence, score, maxScore, actorId, { transaction }).
    // With { transaction } every step joins the caller's transaction, so a batch of marks saves all or nothing.
    // Steps (the same on SQL Server and PostgreSQL): read the current mark, update it or insert it, and when the
    // mark is new or changed, add a history row with the old and new values.
    async upsertScore(data, ...rest) {
        let row, options;
        if (data && typeof data === 'object') {
            row = data;
            options = rest[0] || {};
        } else {
            const [classSubjectId, academicYearId, term, sequence, score, maxScore, actorId, positionalOptions] = rest;
            row = { studentId: data, classSubjectId, academicYearId, term, sequence, score, maxScore, actorId };
            options = positionalOptions || {};
        }
        const request = async () => keyInputs(await requestFor(options.transaction), row);

        const current = (await (await request()).query(`SELECT id, score FROM subject_scores WHERE ${KEY}`)).recordset[0];
        const oldScore = current ? Number(current.score) : null;

        let written;
        if (current) {
            written = await (await requestFor(options.transaction))
                .input('id', sql.Int, current.id)
                .input('score', sql.Decimal(5, 2), row.score)
                .input('maxScore', sql.Decimal(5, 2), row.maxScore)
                .input('actorId', sql.Int, row.actorId)
                .input('now', sql.DateTime2, new Date())
                .query('UPDATE subject_scores SET score = @score, max_score = @maxScore, updated_by = @actorId, updated_at = @now WHERE id = @id');
        } else {
            written = await (await request())
                .input('score', sql.Decimal(5, 2), row.score)
                .input('maxScore', sql.Decimal(5, 2), row.maxScore)
                .input('actorId', sql.Int, row.actorId)
                .query(`INSERT INTO subject_scores (student_id, class_subject_id, academic_year_id, term, sequence, score, max_score, created_by, updated_by)
                        VALUES (@studentId, @classSubjectId, @academicYearId, @term, @sequence, @score, @maxScore, @actorId, @actorId)`);
        }

        // Compared at the column's 2 decimals, as SQL Server compared the DECIMAL(5,2) values.
        const twoDecimals = n => Math.round(Number(n) * 100) / 100;
        if (oldScore === null || twoDecimals(oldScore) !== twoDecimals(row.score)) {
            await (await request())
                .input('old', sql.Decimal(5, 2), oldScore)
                .input('score', sql.Decimal(5, 2), row.score)
                .input('actorId', sql.Int, row.actorId)
                .input('actorType', sql.NVarChar(20), row.actorType || 'teacher')
                .query(`INSERT INTO subject_score_history
                            (score_id, class_subject_id, student_id, academic_year_id, term, sequence, old_score, new_score, changed_by, changed_by_type)
                        SELECT id, class_subject_id, student_id, academic_year_id, term, sequence, @old, @score, @actorId, @actorType
                        FROM subject_scores WHERE ${KEY}`);
        }
        return (written.rowsAffected || []).some(count => count > 0);
    },

    async getHistory(studentId, classSubjectId, academicYearId) {
        await poolConnect;
        const result = await pool.request()
            .input('studentId', sql.Int, studentId)
            .input('classSubjectId', sql.Int, classSubjectId)
            .input('academicYearId', sql.Int, academicYearId)
            .query(`
                SELECT term, sequence, old_score, new_score, changed_by, changed_by_type, changed_at
                FROM subject_score_history
                WHERE student_id = @studentId AND class_subject_id = @classSubjectId AND academic_year_id = @academicYearId
                ORDER BY changed_at DESC
            `);
        return result.recordset;
    },

    // Get students in a class with their scores (both sequences) for a subject
    async getClassStudentsWithScores(classId, classSubjectId, academicYearId, term) {
        await poolConnect;
        const result = await pool.request()
            .input('classId', sql.Int, classId)
            .input('classSubjectId', sql.Int, classSubjectId)
            .input('academicYearId', sql.Int, academicYearId)
            .input('term', sql.NVarChar(10), term)
            .input('no', sql.Bit, false)
            .query(`
                SELECT s.id, s."firstName", s."middleName", s."lastName", s.matricule, s.sex,
                       ss1.score AS seq1_score, ss1.max_score AS seq1_max,
                       ss2.score AS seq2_score, ss2.max_score AS seq2_max
                FROM students s
                LEFT JOIN subject_scores ss1 ON ss1.student_id = s.id
                    AND ss1.class_subject_id = @classSubjectId
                    AND ss1.academic_year_id = @academicYearId
                    AND ss1.term = @term
                    AND ss1.sequence = 1
                LEFT JOIN subject_scores ss2 ON ss2.student_id = s.id
                    AND ss2.class_subject_id = @classSubjectId
                    AND ss2.academic_year_id = @academicYearId
                    AND ss2.term = @term
                    AND ss2.sequence = 2
                WHERE s."currentClassLevel" = @classId AND s."isWithdrawn" = @no
                  -- Only students enrolled in this subject for the year: the same rule saving enforces.
                  AND EXISTS (SELECT 1 FROM class_subject_students css
                              WHERE css.class_subject_id = @classSubjectId AND css.student_id = s.id AND css.academic_year_id = @academicYearId)
                ORDER BY s."lastName", s."firstName"
            `);
        return result.recordset;
    },

    async getReportForStudent(studentId) {
        await poolConnect;
        const result = await pool.request()
            .input('studentId', sql.Int, studentId)
            .query(`SELECT ss.term, ss.sequence, ss.score, ss.max_score,
                           subj.name AS "subjectName", subj.code AS "subjectCode",
                           ss.academic_year_id AS "yearId", ay.name AS "yearName", ay."isCurrent" AS "yearIsCurrent"
                    FROM subject_scores ss
                    JOIN class_subjects cs ON cs.id = ss.class_subject_id
                    JOIN subjects subj ON subj.id = cs.subject_id
                    LEFT JOIN academic_years ay ON ay.id = ss.academic_year_id
                    WHERE ss.student_id = @studentId
                    ORDER BY ss.term, subj.name, ss.sequence`);
        return result.recordset;
    },
};

module.exports = SubjectScoreModel;
