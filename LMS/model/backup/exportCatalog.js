// What a school export contains (model/backup/schoolExport.js).
//
// Completeness does not depend on this file: every table with a school_id column is exported automatically. This
// file only decides the rest, and the export stops if it meets a table or a file column it does not know, so a new
// table can never be left out silently:
//   - GLOBAL_TABLES: tables without school_id, each either exported (reference data) or skipped (platform data);
//   - SECRET_COLUMN: columns never exported (password hashes, tokens);
//   - FILE_COLUMNS: columns naming an uploaded file, copied into files/ in the archive;
//   - SHEETS: the spreadsheets people read (built in JS from the exported rows, the same on both engines).

// Tables without school_id. 'own': only this school's row; 'all': every row (shared reference data); 'skip': not
// school data.
const GLOBAL_TABLES = {
    schools: 'own',
    regions: 'all',
    divisions: 'all',
    subdivisions: 'all',
    accounts: 'skip',              // platform-wide sign-in identities (flag-gated, holds password hashes)
    account_sessions: 'skip',      // sign-in sessions
    platform_admins: 'skip',       // KodoSchool staff
    platform_audit_log: 'skip',
    platform_role_grants: 'skip',
    platform_staff: 'skip',
    schema_migrations: 'skip',     // recorded in data/schema.json instead
    school_signup_requests: 'skip', // the request that created the school (holds a password hash)
    sysdiagrams: 'skip',           // SQL Server Management Studio's database diagrams (created when someone opens them)
};

// Never exported: after a restore, everyone chooses a new password.
const SECRET_COLUMN = /^password$|_hash$|token|secret|csrf/i;

// Columns that name an uploaded file (in UPLOAD_DIR). A column whose name looks like a file and is not listed here
// stops the export, so a new upload field is not forgotten.
const FILE_COLUMNS = {
    students: ['photo'],
    teachers: ['matriculeFile'],
    report_card_settings: ['logo_file', 'signature_file'],
};
const FILE_LIKE_COLUMN = /(file|photo|logo|signature|image|picture|document|attachment)$/i;

// ---------------------------------------------------------------- spreadsheets
// Each sheet: name, file (CSV name), needs (tables that must exist), header, rows(ctx) -> array of arrays.
// ctx.t.<table> is the list of exported rows (secrets removed); helpers below format names, classes and dates.

const byId = rows => new Map((rows || []).map(r => [r.id, r]));
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const yesNo = v => (v === null || v === undefined ? null : v ? 'Yes' : 'No');
const person = p => (p ? [p.lastName, p.firstName, p.middleName].filter(Boolean).join(' ') || p.name || null : null);
const classLabel = c => (c ? [c.name, c.stream && c.stream !== 'Normal' ? c.stream : null, c.option_name].filter(Boolean).join(' ') : null);
const DAY_ORDER = { Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6, Sunday: 7 };
const TERM_ORDER = { First: 1, Second: 2, Third: 3 };
const compare = (...keys) => (a, b) => {
    for (const k of keys) {
        const x = k(a), y = k(b);
        if (x === y) continue;
        if (x === null || x === undefined) return 1;
        if (y === null || y === undefined) return -1;
        return typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    }
    return 0;
};

function lookups(t) {
    const classes = byId(t.classes);
    const students = byId(t.students);
    const subjects = byId(t.subjects);
    const teachers = byId(t.teachers);
    const years = byId(t.academic_years);
    const classSubjects = byId(t.class_subjects);
    const staff = { teacher: teachers, admin: byId(t.admins), auxiliary: byId(t.auxiliary_staff) };
    const studentClass = s => classes.get(s?.currentClassLevel);
    return {
        classes, students, subjects, teachers, years, classSubjects, staff,
        studentName: id => person(students.get(id)),
        matricule: id => students.get(id)?.matricule ?? null,
        studentClass: id => classLabel(studentClass(students.get(id))),
        className: id => classLabel(classes.get(id)),
        section: id => classes.get(id)?.section ?? null,
        subjectName: id => subjects.get(id)?.name ?? null,
        subjectCode: id => subjects.get(id)?.code ?? null,
        teacherName: id => person(teachers.get(id)),
        staffName: (type, id) => person(staff[String(type || '').toLowerCase()]?.get(id)),
        yearName: id => years.get(id)?.name ?? null,
    };
}

const SHEETS = [
    {
        name: 'Students', file: 'students.csv', needs: ['students'],
        header: ['Matricule', 'Last name', 'First name', 'Middle name', 'Sex', 'Date of birth', 'Place of birth', 'Section', 'Class',
            'Year of enrolment', 'Withdrawn', 'Parent / guardian', 'Parent phone', 'Parent phone 2', 'Address', 'Region of origin', 'Division',
            'Medical notes', 'Photo file', 'Registered on'],
        rows: ({ t, l, when }) => [...t.students]
            .sort(compare(s => l.classes.get(s.currentClassLevel)?.rank ?? null, s => l.studentClass(s.id), s => s.lastName, s => s.firstName))
            .map(s => [s.matricule, s.lastName, s.firstName, s.middleName, s.sex, s.dateOfBirth, s.placeOfBirth, s.section, l.studentClass(s.id),
                s.yearOfEnrollment, yesNo(s.isWithdrawn), s.parentName, s.parentPhone, s.parentPhone2, s.address, s.regionOfOrigin, s.division,
                s.medicalStatus, s.photo ? `files/${String(s.photo).split('/').pop()}` : null, when(s.createdAt)]),
    },
    {
        name: 'Staff', file: 'staff.csv', needs: ['teachers'],
        header: ['Type', 'Last name', 'First name', 'Full name', 'Email', 'Phone', 'Role', 'Employment type', 'Section', 'Status', 'Matricule',
            'Gender', 'ID card number', 'Address', 'Registered on'],
        rows: ({ t, when }) => [
            ...(t.teachers || []).map(p => ['Teacher', p.lastName, p.firstName, person(p), p.email, p.phone || p.telephone, p.role, p.employmentType,
                p.section, p.status, p.matricule, p.gender, p.idCardNo, p.address, when(p.createdAt)]),
            ...(t.admins || []).map(p => ['Administrator', null, null, p.name, p.email, null, p.role, null, null, null, null, null, null, null, when(p.createdAt)]),
            ...(t.auxiliary_staff || []).map(p => ['Auxiliary staff', p.lastName, p.firstName, person(p), p.email, p.phone, p.role, null, null, p.status,
                null, null, null, null, when(p.createdAt)]),
        ].sort(compare(r => r[0], r => r[3])),
    },
    {
        name: 'Parents', file: 'parents.csv', needs: ['parents', 'parent_students'],
        header: ['Parent last name', 'Parent first name', 'Phone', 'Email', 'Status', 'Child matricule', 'Child', 'Child class', 'Relationship'],
        rows: ({ t, l }) => {
            const links = new Map();
            for (const link of t.parent_students) (links.get(link.parent_id) || links.set(link.parent_id, []).get(link.parent_id)).push(link);
            return [...t.parents].sort(compare(p => p.lastName, p => p.firstName)).flatMap(p => (links.get(p.id) || [null]).map(link => [
                p.lastName, p.firstName, p.phone, p.email, p.status,
                link ? l.matricule(link.student_id) : null, link ? l.studentName(link.student_id) : null, link ? l.studentClass(link.student_id) : null,
                link?.relationship ?? null]));
        },
    },
    {
        name: 'Classes', file: 'classes.csv', needs: ['classes'],
        header: ['Section', 'Class', 'Stream', 'Option', 'Rank', 'Class master', 'Pupils', 'Registration fee', 'Tuition fee', 'PTA fee', 'Caution fee', 'Practicals fee'],
        rows: ({ t, l }) => {
            const pupils = new Map();
            for (const s of t.students || []) if (!s.isWithdrawn) pupils.set(s.currentClassLevel, (pupils.get(s.currentClassLevel) || 0) + 1);
            return [...t.classes].sort(compare(c => c.section, c => c.rank, c => classLabel(c))).map(c => [c.section, c.name, c.stream, c.option_name, c.rank,
                l.teacherName(c.class_master_id), pupils.get(c.id) || 0, num(c.registration_fee), num(c.tuition_fee), num(c.pta_fee), num(c.caution_fee), num(c.practicals_fee)]);
        },
    },
    {
        name: 'Subjects', file: 'subjects.csv', needs: ['subjects'],
        header: ['Code', 'Name', 'Coefficient', 'Pass mark', 'Categories', 'Hours per week', 'Has laboratory', 'Description'],
        rows: ({ t }) => [...t.subjects].sort(compare(s => s.name)).map(s => [s.code, s.name, num(s.coefficient), num(s.passmark), s.categories,
            num(s.hours_per_week), yesNo(s.has_lab), s.description]),
    },
    {
        name: 'Class subjects', file: 'class_subjects.csv', needs: ['class_subjects'],
        header: ['Section', 'Class', 'Subject code', 'Subject', 'Coefficient', 'Teachers (by term)'],
        rows: ({ t, l }) => {
            const teachersOf = new Map();
            for (const a of t.class_subject_teachers || []) {
                if (a.assignment_status && a.assignment_status !== 'active') continue;
                (teachersOf.get(a.class_subject_id) || teachersOf.set(a.class_subject_id, []).get(a.class_subject_id))
                    .push(`${a.term || ''}${a.academic_year_id ? ` ${l.yearName(a.academic_year_id) || ''}` : ''}: ${l.teacherName(a.teacher_id) || '?'}`.trim());
            }
            return [...t.class_subjects].sort(compare(cs => l.section(cs.class_id), cs => l.classes.get(cs.class_id)?.rank ?? null, cs => l.className(cs.class_id), cs => l.subjectName(cs.subject_id)))
                .map(cs => [l.section(cs.class_id), l.className(cs.class_id), l.subjectCode(cs.subject_id), l.subjectName(cs.subject_id), num(cs.coefficient),
                    (teachersOf.get(cs.id) || []).sort().join('; ') || null]);
        },
    },
    {
        name: 'Marks', file: 'marks.csv', needs: ['subject_scores', 'class_subjects'],
        header: ['Academic year', 'Term', 'Sequence', 'Section', 'Class', 'Matricule', 'Student', 'Subject code', 'Subject', 'Score', 'Out of', 'Last changed'],
        rows: ({ t, l, when }) => t.subject_scores.map(s => {
            const cs = l.classSubjects.get(s.class_subject_id) || {};
            return [l.yearName(s.academic_year_id), s.term, s.sequence, l.section(cs.class_id), l.className(cs.class_id), l.matricule(s.student_id),
                l.studentName(s.student_id), l.subjectCode(cs.subject_id), l.subjectName(cs.subject_id), num(s.score), num(s.max_score), when(s.updated_at || s.created_at)];
        }).sort(compare(r => r[0], r => TERM_ORDER[r[1]] ?? null, r => r[2], r => r[3], r => r[4], r => r[6], r => r[8])),
    },
    {
        name: 'Exam results', file: 'exam_results.csv', needs: ['exam_results', 'exams'],
        header: ['Academic year', 'Term', 'Exam', 'Subject', 'Class', 'Matricule', 'Student', 'Score', 'Pass mark', 'Grade', 'Status', 'Position', 'Remarks', 'Published'],
        rows: ({ t, l }) => {
            const exams = byId(t.exams);
            return t.exam_results.map(r => {
                const e = exams.get(r.examId) || {};
                return [l.yearName(e.academicYearId), e.academicTerm, e.name, l.subjectName(r.subjectId ?? e.subjectId), l.className(e.classLevel),
                    l.matricule(r.studentId), l.studentName(r.studentId), num(r.score), num(r.passmark), r.grade, r.status, r.position, r.remarks, yesNo(r.isPublished)];
            }).sort(compare(r => r[0], r => TERM_ORDER[r[1]] ?? null, r => r[2], r => r[6]));
        },
    },
    {
        name: 'Attendance', file: 'attendance.csv', needs: ['attendance_registers', 'attendance_marks'],
        header: ['Date', 'Academic year', 'Term', 'Class', 'Subject', 'Teacher', 'Start', 'End', 'Matricule', 'Student', 'Status', 'Minutes late', 'Justified', 'Justification'],
        rows: ({ t, l }) => {
            const registers = byId(t.attendance_registers);
            const latest = new Map(); // a mark can be corrected: keep the latest revision for each pupil and register
            for (const m of t.attendance_marks) {
                const key = `${m.register_id}|${m.student_id}`;
                const seen = latest.get(key);
                if (!seen || (m.revision ?? 0) > (seen.revision ?? 0)) latest.set(key, m);
            }
            return [...latest.values()].map(m => {
                const r = registers.get(m.register_id) || {};
                return [r.lesson_date, l.yearName(r.year_id), r.term, l.className(r.class_id), l.subjectName(r.subject_id), l.teacherName(r.teacher_id),
                    r.start_time, r.end_time, l.matricule(m.student_id), l.studentName(m.student_id), m.status, num(m.minutes_late), yesNo(m.justified), m.justification];
            }).sort(compare(r => r[0], r => r[3], r => r[6], r => r[9]));
        },
    },
    {
        name: 'Class fees', file: 'student_fees.csv', needs: ['student_fees'],
        header: ['Matricule', 'Student', 'Class', 'Fee type', 'Amount', 'Paid'],
        rows: ({ t, l }) => t.student_fees.map(f => [l.matricule(f.student_id), l.studentName(f.student_id), l.studentClass(f.student_id), f.fee_type, num(f.amount), yesNo(f.paid)])
            .sort(compare(r => r[2], r => r[1], r => r[3])),
    },
    {
        name: 'Charges', file: 'finance_charges.csv', needs: ['finance_charges'],
        header: ['Academic year', 'Matricule', 'Student', 'Class', 'Description', 'Amount', 'Currency', 'Due date', 'Paid', 'Balance', 'Cancelled', 'Cancellation reason', 'Created on'],
        rows: ({ t, l, when }) => {
            const reversed = new Set((t.finance_reversals || []).map(r => r.payment_id));
            const cancelled = new Map((t.finance_cancellations || []).map(c => [c.charge_id, c]));
            const paid = new Map();
            for (const p of t.finance_payments || []) if (!reversed.has(p.id)) paid.set(p.charge_id, (paid.get(p.charge_id) || 0) + Number(p.amount));
            return t.finance_charges.map(c => {
                const amount = Number(c.amount), done = paid.get(c.id) || 0, cancel = cancelled.get(c.id);
                return [l.yearName(c.year_id), l.matricule(c.student_id), l.studentName(c.student_id), l.studentClass(c.student_id), c.description, amount, c.currency,
                    c.due_date, done, cancel ? 0 : amount - done, yesNo(Boolean(cancel)), cancel?.reason ?? null, when(c.created_at)];
            }).sort(compare(r => r[0], r => r[3], r => r[2], r => r[7]));
        },
    },
    {
        name: 'Payments', file: 'finance_payments.csv', needs: ['finance_payments', 'finance_charges'],
        header: ['Paid on', 'Matricule', 'Student', 'Class', 'For', 'Amount', 'Method', 'Reference', 'Reversed', 'Reversal reason', 'Recorded on'],
        rows: ({ t, l, when }) => {
            const charges = byId(t.finance_charges);
            const reversals = new Map((t.finance_reversals || []).map(r => [r.payment_id, r]));
            return t.finance_payments.map(p => {
                const c = charges.get(p.charge_id) || {}, rev = reversals.get(p.id);
                return [p.paid_on, l.matricule(c.student_id), l.studentName(c.student_id), l.studentClass(c.student_id), c.description, Number(p.amount),
                    p.method, p.reference, yesNo(Boolean(rev)), rev?.reason ?? null, when(p.created_at)];
            }).sort(compare(r => r[0], r => r[2]));
        },
    },
    {
        name: 'Library books', file: 'library_copies.csv', needs: ['library_copies'],
        header: ['Accession number', 'Title', 'Author', 'ISBN', 'Shelf', 'Last action', 'Last action on', 'Pupil (last action)', 'Due date'],
        rows: ({ t, l, when }) => {
            const last = new Map();
            for (const e of t.library_events || []) {
                const seen = last.get(e.copy_id);
                if (!seen || String(e.occurred_at) > String(seen.occurred_at) || (e.occurred_at === seen.occurred_at && Number(e.id) > Number(seen.id))) last.set(e.copy_id, e);
            }
            return [...t.library_copies].sort(compare(c => c.title, c => c.accession)).map(c => {
                const e = last.get(c.id);
                return [c.accession, c.title, c.author, c.isbn, c.shelf, e?.action ?? null, e ? when(e.occurred_at) : null,
                    e?.pupil_id ? `${l.studentName(e.pupil_id) || ''} (${l.matricule(e.pupil_id) || ''})` : null, e?.due_date ?? null];
            });
        },
    },
    {
        name: 'Library history', file: 'library_events.csv', needs: ['library_events', 'library_copies'],
        header: ['When', 'Action', 'Accession number', 'Title', 'Pupil matricule', 'Pupil', 'Staff', 'Due date', 'Note'],
        rows: ({ t, l, when }) => {
            const copies = byId(t.library_copies);
            return [...t.library_events].sort(compare(e => e.occurred_at, e => Number(e.id))).map(e => {
                const c = copies.get(e.copy_id) || {};
                return [when(e.occurred_at), e.action, c.accession, c.title, e.pupil_id ? l.matricule(e.pupil_id) : null, e.pupil_id ? l.studentName(e.pupil_id) : null,
                    e.staff_id ? l.staffName(e.staff_type, e.staff_id) : null, e.due_date, e.note];
            });
        },
    },
    {
        name: 'Laboratory items', file: 'lab_items.csv', needs: ['lab_items'],
        header: ['Name', 'Category', 'Kind', 'Unit', 'In stock', 'Minimum', 'Location', 'Batch', 'Expiry', 'Restricted', 'Hazard'],
        rows: ({ t }) => {
            const stock = new Map();
            for (const m of t.lab_movements || []) stock.set(m.item_id, (stock.get(m.item_id) || 0) + Number(m.delta || 0));
            return [...t.lab_items].sort(compare(i => i.category, i => i.name)).map(i => [i.name, i.category, i.kind, i.unit, Math.round((stock.get(i.id) || 0) * 1000) / 1000,
                num(i.minimum), i.location, i.batch, i.expiry, yesNo(i.restricted), i.hazard]);
        },
    },
    {
        name: 'Laboratory movements', file: 'lab_movements.csv', needs: ['lab_movements', 'lab_items'],
        header: ['When', 'Item', 'Action', 'Change', 'By', 'Note'],
        rows: ({ t, l, when }) => {
            const items = byId(t.lab_items);
            return [...t.lab_movements].sort(compare(m => m.occurred_at, m => Number(m.id)))
                .map(m => [when(m.occurred_at), items.get(m.item_id)?.name ?? null, m.action, num(m.delta), l.staffName(m.actor_type, m.actor_id), m.note]);
        },
    },
    {
        name: 'Timetable', file: 'timetable.csv', needs: ['timetables'],
        header: ['Academic year', 'Term', 'Section', 'Class', 'Day', 'Start', 'End', 'Subject', 'Teacher', 'Room'],
        rows: ({ t, l }) => t.timetables.map(x => [l.yearName(x.academic_year_id), x.academic_term, l.section(x.class_id), l.className(x.class_id), x.day_of_week,
            x.start_time, x.end_time, l.subjectName(x.subject_id), l.teacherName(x.teacher_id), x.room])
            .sort(compare(r => r[0], r => TERM_ORDER[r[1]] ?? null, r => r[2], r => r[3], r => DAY_ORDER[r[4]] ?? null, r => r[5])),
    },
    {
        name: 'Academic years', file: 'academic_years.csv', needs: ['academic_years'],
        header: ['Year', 'From', 'To', 'Current'],
        rows: ({ t }) => [...t.academic_years].sort(compare(y => y.fromYear)).map(y => [y.name, y.fromYear, y.toYear, yesNo(y.isCurrent)]),
    },
];

module.exports = { GLOBAL_TABLES, SECRET_COLUMN, FILE_COLUMNS, FILE_LIKE_COLUMN, SHEETS, lookups };
