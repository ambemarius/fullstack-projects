-- Automatic school backups (model/backup/exportJobs.js). Additive.
--
-- school_exports.kind: 'manual' (an administrator asked), 'monthly' (prepared on or after the 1st when nobody
-- exported that month) or 'term' (prepared at an end-of-term date the school sets).
-- school_exports.occasion: which automatic run it was ('monthly:2026-12', 'term:2026-12-20'); unique per school,
-- so a restart or a second server never prepares the same automatic export twice.
-- requested_by becomes optional: automatic exports have no requesting administrator.
-- school_backup_settings: the school's choices (monthly safety net on or off, end-of-term dates as DD/MM).
-- The file is one batch: statements that use the new columns run through EXEC.

IF COL_LENGTH('dbo.school_exports', 'kind') IS NULL
    ALTER TABLE dbo.school_exports ADD kind VARCHAR(10) NOT NULL CONSTRAINT DF_school_exports_kind DEFAULT 'manual'
        CONSTRAINT CK_school_exports_kind CHECK (kind IN ('manual', 'monthly', 'term'));
IF COL_LENGTH('dbo.school_exports', 'occasion') IS NULL
    ALTER TABLE dbo.school_exports ADD occasion VARCHAR(40) NULL;
ALTER TABLE dbo.school_exports ALTER COLUMN requested_by INT NULL;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_school_exports_occasion' AND object_id = OBJECT_ID('dbo.school_exports'))
    EXEC (N'CREATE UNIQUE INDEX UX_school_exports_occasion ON dbo.school_exports (school_id, occasion) WHERE occasion IS NOT NULL;');

IF OBJECT_ID('dbo.school_backup_settings', 'U') IS NULL
CREATE TABLE dbo.school_backup_settings (
    school_id   INT          NOT NULL CONSTRAINT DF_school_backup_settings_school_session DEFAULT (CONVERT(INT, SESSION_CONTEXT(N'school_id')))
                             CONSTRAINT PK_school_backup_settings PRIMARY KEY
                             CONSTRAINT FK_school_backup_settings_school REFERENCES dbo.schools(id),
    monthly     BIT          NOT NULL CONSTRAINT DF_school_backup_settings_monthly DEFAULT 1,
    term_ends   VARCHAR(40)  NULL,
    updated_by  INT          NULL,
    updated_at  DATETIME2    NOT NULL CONSTRAINT DF_school_backup_settings_updated DEFAULT SYSUTCDATETIME()
);

-- Row-level security, like the other school tables.
IF EXISTS (SELECT 1 FROM sys.security_policies WHERE name = N'school_isolation')
   AND NOT EXISTS (SELECT 1 FROM sys.security_predicates WHERE target_object_id = OBJECT_ID(N'dbo.school_backup_settings'))
    EXEC (N'ALTER SECURITY POLICY security.school_isolation
        ADD FILTER PREDICATE security.fn_school_rows(school_id) ON dbo.school_backup_settings,
        ADD BLOCK PREDICATE security.fn_school_rows(school_id) ON dbo.school_backup_settings AFTER INSERT,
        ADD BLOCK PREDICATE security.fn_school_rows(school_id) ON dbo.school_backup_settings AFTER UPDATE;');
