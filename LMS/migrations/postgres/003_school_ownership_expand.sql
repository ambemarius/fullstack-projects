-- PostgreSQL version of migrations/003_school_ownership_expand.sql.
-- Expand only. NULL means unresolved, never a wildcard in future scoped repositories.
-- No inferred school assignment, global-key removal, actor guessing or legacy rewrite.

DO $$
DECLARE
    owned CONSTANT TEXT[] := ARRAY[
        'admins','teachers','classes','subjects','academic_years','students',
        'student_fees','auxiliary_staff','class_subjects','class_subject_teachers',
        'class_subject_students','academic_year_students','academic_year_teachers',
        'exams','questions','exam_results','time_slots','subject_allocations',
        'subject_scores','timetables'];
    t   TEXT;
    rel RECORD;
BEGIN
    -- school_id, a (school_id, id) key and a foreign key to schools on every school-owned table.
    FOREACH t IN ARRAY (SELECT array_agg(x ORDER BY x) FROM unnest(owned) x) LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN school_id INT NULL', t);
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (school_id, id)', t, 'uq_tenant_' || t);
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (school_id) REFERENCES schools(id)', t, 'fk_school_' || t);
    END LOOP;

    -- Every original single-column relationship between school-owned tables gets a
    -- second, same-school FK. Keep original constraints and cascade behaviour intact.
    FOR rel IN
        SELECT child.relname AS child, parent.relname AS parent, col.attname AS col, fk.conname AS name
        FROM pg_constraint fk
        JOIN pg_class child  ON child.oid  = fk.conrelid
        JOIN pg_class parent ON parent.oid = fk.confrelid
        JOIN pg_attribute col    ON col.attrelid = fk.conrelid  AND col.attnum = fk.conkey[1]
        JOIN pg_attribute refcol ON refcol.attrelid = fk.confrelid AND refcol.attnum = fk.confkey[1]
        WHERE fk.contype = 'f'
          AND child.relnamespace = 'public'::regnamespace AND parent.relnamespace = 'public'::regnamespace
          AND child.relname = ANY (owned) AND parent.relname = ANY (owned)
          AND refcol.attname = 'id' AND fk.conname NOT LIKE 'tenant\_%'
          AND array_length(fk.conkey, 1) = 1
        ORDER BY child.relname, fk.conname
    LOOP
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (school_id, %I) REFERENCES %I (school_id, id)',
                       rel.child, 'tenant_' || rel.name, rel.col, rel.parent);
    END LOOP;
END $$;
