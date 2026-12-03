-- PostgreSQL version of migrations/026_teacher_first_password.sql.
-- First sign-in password change for teachers. Additive: one column.
--   must_change_password = TRUE when the administration sets the password (registration or password recovery);
--   the teacher must choose their own password before using KodoSchool, then it goes back to FALSE.
-- Existing teachers keep FALSE (nothing changes for them until their password is set again by the administration).

ALTER TABLE teachers ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
