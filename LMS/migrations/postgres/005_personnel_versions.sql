-- PostgreSQL version of migrations/005_personnel_versions.sql.
-- Additive support for scoped personnel writes; no profile/status backfill.

ALTER TABLE students ADD COLUMN profile_version INT NOT NULL DEFAULT 1
    CONSTRAINT ck_student_profile_version CHECK (profile_version > 0);
ALTER TABLE teachers ADD COLUMN profile_version INT NOT NULL DEFAULT 1
    CONSTRAINT ck_teacher_profile_version CHECK (profile_version > 0);

ALTER TABLE identity_audit_events
    ADD COLUMN reason_code             VARCHAR(40)  NULL,
    ADD COLUMN resource_version_before INT          NULL,
    ADD COLUMN resource_version_after  INT          NULL,
    ADD COLUMN changed_fields          VARCHAR(500) NULL;

ALTER TABLE identity_audit_events ADD CONSTRAINT ck_identity_audit_reason CHECK (reason_code IN
    ('registration','profile_correction','administrative','withdrawal','return_to_school','employment_change'));
