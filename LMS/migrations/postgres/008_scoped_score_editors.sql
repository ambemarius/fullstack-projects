-- PostgreSQL version of migrations/008_scoped_score_editors.sql.
-- Preserve ambiguous legacy created_by values; new writes name a verified canonical editor.

ALTER TABLE subject_scores ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE subject_scores
    ADD COLUMN score_version INT NOT NULL DEFAULT 1,
    ADD COLUMN last_editor_account_id INT NULL,
    ADD COLUMN last_editor_membership_id INT NULL;

ALTER TABLE subject_scores ADD CONSTRAINT ck_score_version CHECK (score_version > 0);
ALTER TABLE subject_scores ADD CONSTRAINT fk_score_canonical_editor
    FOREIGN KEY (school_id, last_editor_membership_id, last_editor_account_id)
    REFERENCES school_memberships(school_id, id, account_id);
ALTER TABLE subject_scores ADD CONSTRAINT ck_score_editor CHECK (created_by IS NOT NULL OR
    (last_editor_account_id IS NOT NULL AND last_editor_membership_id IS NOT NULL AND school_id IS NOT NULL));
