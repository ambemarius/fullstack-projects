-- PostgreSQL version of migrations/024_row_level_security.sql.
--
-- PostgreSQL itself separates schools. On every school table (the ones migration 021 made require school_id),
-- one policy, school_isolation:
--   USING       reads, updates and deletes only see rows of the school in app_school_id()
--   WITH CHECK  a row cannot be inserted, or changed, to belong to another school
-- The app sets app.school_id on every query from the signed-in account (config/database.js), so every
-- request of a school's administrator, teacher, parent, student or staff member works inside that school
-- only, even if a query forgets its school filter or asks for another school's record by id.
--
-- Phase: when no school is set (sign-in pages before the account is known, the KodoSchool platform console,
-- migrations and maintenance scripts) rows are not filtered, as before.
--
-- IMPORTANT, unlike SQL Server: superusers and roles with BYPASSRLS ignore every policy. The app must
-- connect as an ordinary role (see README.md). FORCE ROW LEVEL SECURITY makes the policy apply to the
-- table owner too, so the app role may own the tables.

-- Puts one table under school isolation. Migration 025 and later school tables call it as well.
CREATE OR REPLACE PROCEDURE apply_school_isolation(target REGCLASS)
LANGUAGE plpgsql
AS $$
BEGIN
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format('DROP POLICY IF EXISTS school_isolation ON %s', target);
    EXECUTE format('CREATE POLICY school_isolation ON %s
                        USING      (app_school_id() IS NULL OR school_id = app_school_id())
                        WITH CHECK (app_school_id() IS NULL OR school_id = app_school_id())', target);
END $$;

DO $$
DECLARE
    t TEXT;
    n_tables INT := 0;
BEGIN
    -- every table on which migration 021 made school_id required
    FOR t IN
        SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.conname = 'ck_' || c.relname || '_school_required')
        ORDER BY c.relname
    LOOP
        CALL apply_school_isolation(t::regclass);
        n_tables := n_tables + 1;
    END LOOP;
    IF n_tables = 0 THEN
        RAISE EXCEPTION 'No school tables found: run migration 021 first.';
    END IF;
END $$;
