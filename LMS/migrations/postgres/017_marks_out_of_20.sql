-- PostgreSQL version of migrations/017_marks_out_of_20.sql.
-- Sequence marks are always out of 20 (Cameroon secondary grading).
-- Converts existing marks to /20 (score x 20 / max_score, 2 decimals), makes 20 the default maximum, and
-- enforces 0 <= score <= 20 with max_score = 20 in the database. Mark history values are converted too.

-- History first: it is converted using each score's current maximum.
UPDATE subject_score_history h SET
    old_score = CASE WHEN h.old_score IS NULL THEN NULL ELSE round(h.old_score * 20.0 / NULLIF(s.max_score, 0), 2) END,
    new_score = round(h.new_score * 20.0 / NULLIF(s.max_score, 0), 2)
FROM subject_scores s
WHERE s.id = h.score_id AND s.max_score <> 20 AND s.max_score > 0
  AND (h.old_score > 20 OR h.new_score > 20);

UPDATE subject_scores SET score = round(score * 20.0 / max_score, 2), max_score = 20, updated_at = now()
WHERE max_score <> 20 AND max_score > 0;

ALTER TABLE subject_scores ALTER COLUMN max_score SET DEFAULT 20;
ALTER TABLE subject_scores ADD CONSTRAINT ck_ss_score_out_of_20 CHECK (max_score = 20 AND score >= 0 AND score <= 20);
