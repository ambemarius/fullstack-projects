-- PostgreSQL version of migrations/007_scoped_academic_links.sql.
-- Existing teacher links have unknown years; never infer one from current school settings.

ALTER TABLE class_subject_teachers
    ADD COLUMN academic_year_id INT NULL,
    ADD COLUMN assignment_status VARCHAR(10) NOT NULL DEFAULT 'active',
    ADD COLUMN link_version INT NOT NULL DEFAULT 1;
ALTER TABLE class_subject_students
    ADD COLUMN enrolment_status VARCHAR(10) NOT NULL DEFAULT 'active',
    ADD COLUMN link_version INT NOT NULL DEFAULT 1;

ALTER TABLE class_subject_teachers DROP CONSTRAINT uq_cst;
-- academic_year_id may be NULL: SQL Server unique keys treat NULLs as equal.
ALTER TABLE class_subject_teachers ADD CONSTRAINT uq_cst_year
    UNIQUE NULLS NOT DISTINCT (class_subject_id, teacher_id, term, academic_year_id);
ALTER TABLE class_subject_teachers ADD CONSTRAINT fk_assignment_year
    FOREIGN KEY (academic_year_id) REFERENCES academic_years(id);
ALTER TABLE class_subject_teachers ADD CONSTRAINT tenant_fk_assignment_year
    FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years(school_id, id);
ALTER TABLE class_subject_teachers
    ADD CONSTRAINT ck_assignment_status  CHECK (assignment_status IN ('active','revoked')),
    ADD CONSTRAINT ck_assignment_version CHECK (link_version > 0);
ALTER TABLE class_subject_students
    ADD CONSTRAINT ck_enrolment_status  CHECK (enrolment_status IN ('active','revoked')),
    ADD CONSTRAINT ck_enrolment_version CHECK (link_version > 0);
