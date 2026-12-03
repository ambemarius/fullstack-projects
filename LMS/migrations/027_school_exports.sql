-- School data exports (backups the school administrator downloads). Additive: one new school table.
--
-- One row per export: who asked for it and from where, whether the archive is password-protected, its state
-- (queued, running, ready, failed, expired), size, checksum, expiry and downloads. The archive itself is a
-- file in EXPORT_DIR named by file_key; it is deleted when it expires (24 hours). The rows stay as the
-- school's record of who exported its data and when. The ZIP password is never stored.
-- Like every school table it requires school_id, is stamped from the request's school and is covered by
-- row-level security (security.school_isolation, migration 024).

IF OBJECT_ID('dbo.school_exports', 'U') IS NULL
CREATE TABLE dbo.school_exports (
    id                  INT IDENTITY(1,1) CONSTRAINT PK_school_exports PRIMARY KEY,
    school_id           INT           NULL CONSTRAINT DF_school_exports_school_session DEFAULT (CONVERT(INT, SESSION_CONTEXT(N'school_id')))
                                      CONSTRAINT FK_school_exports_school REFERENCES dbo.schools(id),
    requested_by        INT           NOT NULL,
    requested_by_name   NVARCHAR(200) NULL,
    request_ip          NVARCHAR(45)  NULL,
    status              VARCHAR(12)   NOT NULL CONSTRAINT CK_school_exports_status CHECK (status IN ('queued', 'running', 'ready', 'failed', 'expired')),
    encrypted           BIT           NOT NULL CONSTRAINT DF_school_exports_encrypted DEFAULT 0,
    file_key            CHAR(32)      NULL,
    file_name           NVARCHAR(120) NULL,
    file_bytes          BIGINT        NULL,
    sha256              CHAR(64)      NULL,
    record_count        INT           NULL,
    error               NVARCHAR(300) NULL,
    created_at          DATETIME2     NOT NULL CONSTRAINT DF_school_exports_created DEFAULT SYSUTCDATETIME(),
    started_at          DATETIME2     NULL,
    finished_at         DATETIME2     NULL,
    expires_at          DATETIME2     NULL,
    download_count      INT           NOT NULL CONSTRAINT DF_school_exports_downloads DEFAULT 0,
    last_downloaded_at  DATETIME2     NULL,
    last_downloaded_by  INT           NULL,
    CONSTRAINT CK_school_exports_school_required CHECK (school_id IS NOT NULL)
);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_school_exports_school' AND object_id = OBJECT_ID('dbo.school_exports'))
    CREATE INDEX IX_school_exports_school ON dbo.school_exports (school_id, created_at);
-- At most one export waiting or running per school.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_school_exports_active' AND object_id = OBJECT_ID('dbo.school_exports'))
    CREATE UNIQUE INDEX UX_school_exports_active ON dbo.school_exports (school_id) WHERE status IN ('queued', 'running');

-- Row-level security, like the other school tables.
IF EXISTS (SELECT 1 FROM sys.security_policies WHERE name = N'school_isolation')
   AND NOT EXISTS (SELECT 1 FROM sys.security_predicates WHERE target_object_id = OBJECT_ID(N'dbo.school_exports'))
    EXEC (N'ALTER SECURITY POLICY security.school_isolation
        ADD FILTER PREDICATE security.fn_school_rows(school_id) ON dbo.school_exports,
        ADD BLOCK PREDICATE security.fn_school_rows(school_id) ON dbo.school_exports AFTER INSERT,
        ADD BLOCK PREDICATE security.fn_school_rows(school_id) ON dbo.school_exports AFTER UPDATE;');
