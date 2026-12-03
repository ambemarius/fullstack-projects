-- PostgreSQL version of migrations/029_backup_schedule.sql.
-- Automatic school backups (model/backup/exportJobs.js). Additive.
--
-- school_exports.kind: 'manual' (an administrator asked), 'monthly' (prepared on or after the 1st when nobody
-- exported that month) or 'term' (prepared at an end-of-term date the school sets).
-- school_exports.occasion: which automatic run it was ('monthly:2026-12', 'term:2026-12-20'); unique per school,
-- so a restart or a second server never prepares the same automatic export twice.
-- requested_by becomes optional: automatic exports have no requesting administrator.
-- school_backup_settings: the school's choices (monthly safety net on or off, end-of-term dates as DD/MM).

ALTER TABLE school_exports ADD COLUMN kind VARCHAR(10) NOT NULL DEFAULT 'manual'
    CONSTRAINT ck_school_exports_kind CHECK (kind IN ('manual', 'monthly', 'term'));
ALTER TABLE school_exports ADD COLUMN occasion VARCHAR(40) NULL;
ALTER TABLE school_exports ALTER COLUMN requested_by DROP NOT NULL;
CREATE UNIQUE INDEX ux_school_exports_occasion ON school_exports (school_id, occasion) WHERE occasion IS NOT NULL;

CREATE TABLE school_backup_settings (
    school_id  INT          NOT NULL DEFAULT app_school_id()
                            CONSTRAINT pk_school_backup_settings PRIMARY KEY
                            CONSTRAINT fk_school_backup_settings_school REFERENCES schools(id),
    monthly    BOOLEAN      NOT NULL DEFAULT TRUE,
    term_ends  VARCHAR(40)  NULL,
    updated_by INT          NULL,
    updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Row-level security, like the other school tables.
CALL apply_school_isolation('school_backup_settings');
