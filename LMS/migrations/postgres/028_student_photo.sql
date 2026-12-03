-- PostgreSQL version of migrations/028_student_photo.sql.
-- Pupil photos. Additive: one nullable column.
--
-- The registration form uploaded a photo but no column kept it, so the file was lost. students.photo holds the
-- photo's address in the private upload folder ("/files/photos-....jpg"), shown on the pupil's record and on
-- report cards, and copied into school backups (model/backup/exportCatalog.js FILE_COLUMNS).

ALTER TABLE students ADD COLUMN photo VARCHAR(200) NULL;
