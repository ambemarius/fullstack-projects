-- PostgreSQL version of migrations/021_school_isolation_foundation.sql.
--
-- 1. school_id is added to the school tables that lacked it, filled from the row each one belongs to:
--    parent_students (student), subject_score_history (class subject), staff_duty_classes and
--    staff_duty_departments (duty), notifications (the only school).
-- 2. On every school table, school_id is required (CHECK school_id IS NOT NULL), has an index that starts with
--    it and a foreign key to schools. Existing indexes and keys are left as they are.
-- 3. New rows are stamped with the request's school: DEFAULT app_school_id() (the session setting
--    app.school_id, which the app sets on every query) replaces a fixed default. An insert that leaves
--    school_id out while no school is set fails instead of landing in school 1.
-- 4. A parent's phone and email are unique within a school, not across the platform.
--
-- Rows that still have no school are given the only school; with more than one school the migration stops.
-- Identity and platform bookkeeping tables keep their own rules. Row-level security comes in migration 024.

-- The request's school, or NULL when none is set (SQL Server: SESSION_CONTEXT('school_id')).
-- current_setting(..., true) returns NULL when the setting was never defined, '' after a reset.
CREATE OR REPLACE FUNCTION app_school_id() RETURNS INT
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT NULLIF(current_setting('app.school_id', true), '')::INT $$;

-- ---------------------------------------------------------------- 1. tables that lacked school_id
ALTER TABLE parent_students        ADD COLUMN IF NOT EXISTS school_id INT NULL;
ALTER TABLE subject_score_history  ADD COLUMN IF NOT EXISTS school_id INT NULL;
ALTER TABLE staff_duty_classes     ADD COLUMN IF NOT EXISTS school_id INT NULL;
ALTER TABLE staff_duty_departments ADD COLUMN IF NOT EXISTS school_id INT NULL;
ALTER TABLE notifications          ADD COLUMN IF NOT EXISTS school_id INT NULL;

UPDATE parent_students ps        SET school_id = s.school_id  FROM students s       WHERE s.id = ps.student_id       AND ps.school_id IS NULL;
UPDATE subject_score_history h   SET school_id = cs.school_id FROM class_subjects cs WHERE cs.id = h.class_subject_id AND h.school_id IS NULL;
UPDATE staff_duty_classes c      SET school_id = d.school_id  FROM staff_duties d    WHERE d.id = c.duty_id           AND c.school_id IS NULL;
UPDATE staff_duty_departments x  SET school_id = d.school_id  FROM staff_duties d    WHERE d.id = x.duty_id           AND x.school_id IS NULL;

-- ---------------------------------------------------------------- 2-3. every school table
DO $$
DECLARE
    skip CONSTANT TEXT[] := ARRAY['schools', 'identity_audit_events', 'legacy_account_map', 'legacy_adoption_runs',
        'membership_roles', 'ownership_reconciliation_items', 'ownership_reconciliation_runs', 'school_invitations',
        'school_memberships', 'staff_profile_links'];
    only_school INT := (SELECT CASE WHEN count(*) = 1 THEN min(id) END FROM schools);
    t        TEXT;
    col_num  SMALLINT;
    has_rows BOOLEAN;
BEGIN
    FOR t, col_num IN
        SELECT c.relname, a.attnum
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE a.attname = 'school_id' AND NOT a.attisdropped AND c.relkind = 'r'
          AND c.relnamespace = 'public'::regnamespace AND c.relname <> ALL (skip)
        ORDER BY c.relname
    LOOP
        -- rows without a school: only the single existing school can own them
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE school_id IS NULL)', t) INTO has_rows;
        IF has_rows THEN
            IF only_school IS NULL THEN
                RAISE EXCEPTION 'Rows without a school cannot be assigned while several schools exist (table %).', t;
            END IF;
            EXECUTE format('UPDATE %I SET school_id = $1 WHERE school_id IS NULL', t) USING only_school;
        END IF;

        -- required
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t::regclass AND conname = 'ck_' || t || '_school_required') THEN
            EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (school_id IS NOT NULL)', t, 'ck_' || t || '_school_required');
        END IF;

        -- stamped from the request's school instead of a fixed school
        EXECUTE format('ALTER TABLE %I ALTER COLUMN school_id SET DEFAULT app_school_id()', t);

        -- an index that starts with school_id
        IF NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = t::regclass AND i.indkey[0] = col_num) THEN
            EXECUTE format('CREATE INDEX %I ON %I (school_id)', 'ix_' || t || '_school', t);
        END IF;

        -- a foreign key to schools
        IF NOT EXISTS (SELECT 1 FROM pg_constraint f
                       WHERE f.conrelid = t::regclass AND f.contype = 'f' AND f.confrelid = 'schools'::regclass
                         AND col_num = ANY (f.conkey)) THEN
            EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (school_id) REFERENCES schools(id)', t, 'fk_' || t || '_school');
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------- 4. parents: unique within a school
ALTER TABLE parents DROP CONSTRAINT IF EXISTS uq_parents_phone;
DROP INDEX IF EXISTS ux_parents_email;
CREATE UNIQUE INDEX ux_parents_school_phone ON parents (school_id, phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX ux_parents_school_email ON parents (school_id, email) WHERE email IS NOT NULL;
