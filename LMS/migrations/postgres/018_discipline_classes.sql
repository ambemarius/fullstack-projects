-- PostgreSQL version of migrations/018_discipline_classes.sql.
-- Classes a discipline master looks after. Additive: one new table.
-- A discipline-master duty with no rows here keeps school-wide oversight (how the duty worked before).
-- With rows, the discipline master reviews, corrects and justifies attendance only for those classes.

CREATE TABLE staff_duty_classes (
    duty_id  INT         NOT NULL CONSTRAINT fk_staff_duty_classes_duty REFERENCES staff_duties(id) ON DELETE CASCADE,
    class_id INT         NOT NULL CONSTRAINT fk_staff_duty_classes_class REFERENCES classes(id),
    added_by INT         NULL,
    added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT pk_staff_duty_classes PRIMARY KEY (duty_id, class_id)
);
CREATE INDEX ix_staff_duty_classes_class ON staff_duty_classes (class_id);
