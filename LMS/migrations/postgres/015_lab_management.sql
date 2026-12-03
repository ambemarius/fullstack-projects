-- PostgreSQL version of migrations/015_lab_management.sql.
-- Laboratory management: subject laboratories, hazard classes, equipment return accounting,
-- stock counts and disposal.

-- Each item belongs to a subject laboratory.
ALTER TABLE lab_items ADD CONSTRAINT ck_lab_items_subject
    CHECK (category IN ('Physics', 'Chemistry', 'Biology', 'Geology', 'General lab'));
ALTER TABLE lab_items ADD COLUMN hazard VARCHAR(20) NOT NULL DEFAULT 'none';
ALTER TABLE lab_items ADD CONSTRAINT ck_lab_items_hazard
    CHECK (hazard IN ('none', 'flammable', 'corrosive', 'toxic', 'oxidising', 'irritant', 'environmental', 'biohazard'));

-- Requests: the practical's class, when equipment must come back, and how it came back.
ALTER TABLE lab_requests
    ADD COLUMN class_id     INT NULL,
    ADD COLUMN return_by    DATE NULL,
    ADD COLUMN returned_qty NUMERIC(12,3) NULL,
    ADD COLUMN damaged_qty  NUMERIC(12,3) NULL,
    ADD COLUMN missing_qty  NUMERIC(12,3) NULL,
    ADD COLUMN closed_at    TIMESTAMPTZ NULL,
    ADD COLUMN close_note   VARCHAR(200) NULL;

ALTER TABLE lab_requests ADD CONSTRAINT fk_lab_requests_class FOREIGN KEY (class_id) REFERENCES classes(id);
ALTER TABLE lab_requests ADD CONSTRAINT ck_lab_requests_return_by CHECK (return_by IS NULL OR return_by >= needed_on);
ALTER TABLE lab_requests ADD CONSTRAINT ck_lab_requests_accounting CHECK (
    COALESCE(returned_qty, 0) >= 0 AND COALESCE(damaged_qty, 0) >= 0 AND COALESCE(missing_qty, 0) >= 0
    AND COALESCE(returned_qty, 0) + COALESCE(damaged_qty, 0) + COALESCE(missing_qty, 0) <= quantity);

CREATE INDEX ix_lab_requests_open ON lab_requests (school_id, status, return_by) INCLUDE (requested_by_type, requested_by_id);

-- Movements: notes for counts and disposals, and the new actions.
ALTER TABLE lab_movements ADD COLUMN note VARCHAR(200) NULL;
ALTER TABLE lab_movements DROP CONSTRAINT ck_lab_movements_action;
ALTER TABLE lab_movements ADD CONSTRAINT ck_lab_movements_action
    CHECK (action IN ('receive', 'approve', 'decline', 'issue', 'return', 'damage', 'lost', 'consume', 'adjust', 'dispose'));
