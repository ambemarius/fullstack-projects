-- PostgreSQL version of migrations/006_academic_tenant_keys.sql.
-- Reviewed synthetic expand: retain unresolved-row uniqueness; scope resolved business keys.
-- Canonical accounts remain globally unique. No ownership or actor backfill is inferred.

-- Original single-column business keys (PostgreSQL named them <table>_<column>_key in 001)
-- become unique per school, and stay globally unique for rows whose school is still unresolved.
DO $$
DECLARE
    k RECORD;
BEGIN
    FOR k IN SELECT * FROM (VALUES
        ('admins','email'), ('teachers','email'), ('students','matricule'), ('auxiliary_staff','email'),
        ('subjects','code'), ('academic_years','name')) AS keys(tbl, col)
        ORDER BY tbl
    LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_constraint
                       WHERE conrelid = k.tbl::regclass AND conname = k.tbl || '_' || k.col || '_key' AND contype = 'u') THEN
            RAISE EXCEPTION 'Expected original business key missing; review schema';
        END IF;
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', k.tbl, k.tbl || '_' || k.col || '_key');
        EXECUTE format('CREATE UNIQUE INDEX %I ON %I (school_id, %I) WHERE school_id IS NOT NULL',
                       'ux_school_' || k.tbl || '_' || k.col, k.tbl, k.col);
        EXECUTE format('CREATE UNIQUE INDEX %I ON %I (%I) WHERE school_id IS NULL',
                       'ux_unresolved_' || k.tbl || '_' || k.col, k.tbl, k.col);
    END LOOP;
END $$;

ALTER TABLE classes DROP CONSTRAINT uq_class;
CREATE UNIQUE INDEX ux_class_school     ON classes (school_id, section, name, stream) NULLS NOT DISTINCT WHERE school_id IS NOT NULL;
CREATE UNIQUE INDEX ux_class_unresolved ON classes (section, name, stream)            NULLS NOT DISTINCT WHERE school_id IS NULL;

DROP INDEX ux_academic_year_current;
-- Preserve the old index name for the unresolved compatibility check in legacy model DDL.
CREATE UNIQUE INDEX ux_academic_year_current        ON academic_years ("isCurrent") WHERE "isCurrent" AND school_id IS NULL;
CREATE UNIQUE INDEX ux_academic_year_current_school ON academic_years (school_id)   WHERE "isCurrent" AND school_id IS NOT NULL;

ALTER TABLE academic_years ALTER COLUMN "createdBy" DROP NOT NULL;
ALTER TABLE academic_years
    ADD COLUMN created_by_account_id INT NULL,
    ADD COLUMN setup_version INT NOT NULL DEFAULT 1;
ALTER TABLE classes  ADD COLUMN setup_version INT NOT NULL DEFAULT 1;
ALTER TABLE subjects ADD COLUMN setup_version INT NOT NULL DEFAULT 1;

ALTER TABLE academic_years ADD CONSTRAINT fk_year_canonical_creator
    FOREIGN KEY (school_id, created_by_account_id) REFERENCES school_memberships(school_id, account_id);
ALTER TABLE academic_years ADD CONSTRAINT ck_year_creator CHECK ("createdBy" IS NOT NULL OR created_by_account_id IS NOT NULL);
ALTER TABLE academic_years ADD CONSTRAINT ck_year_setup_version CHECK (setup_version > 0);
ALTER TABLE classes  ADD CONSTRAINT ck_class_setup_version   CHECK (setup_version > 0);
ALTER TABLE subjects ADD CONSTRAINT ck_subject_setup_version CHECK (setup_version > 0);
