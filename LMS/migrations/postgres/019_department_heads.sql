-- PostgreSQL version of migrations/019_department_heads.sql.
-- Head of Department: the subject and section a head-of-department duty covers. Additive: one new table.
-- section NULL = both sections (the whole school).

CREATE TABLE staff_duty_departments (
    duty_id    INT         NOT NULL CONSTRAINT pk_staff_duty_departments PRIMARY KEY
                           CONSTRAINT fk_staff_duty_departments_duty REFERENCES staff_duties(id) ON DELETE CASCADE,
    subject_id INT         NOT NULL CONSTRAINT fk_staff_duty_departments_subject REFERENCES subjects(id),
    section    VARCHAR(20) NULL CONSTRAINT ck_staff_duty_departments_section CHECK (section IN ('Anglophone', 'Francophone')),
    set_by     INT         NULL,
    set_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Allow the new duty name (the list is otherwise unchanged).
ALTER TABLE staff_duties DROP CONSTRAINT ck_staff_duties_duty;
ALTER TABLE staff_duties ADD CONSTRAINT ck_staff_duties_duty
    CHECK (duty IN ('bursar', 'librarian', 'lab_attendant', 'discipline_master', 'head_of_department'));
