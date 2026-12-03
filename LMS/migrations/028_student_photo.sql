-- Pupil photos. Additive: one nullable column.
--
-- The registration form uploaded a photo but no column kept it, so the file was lost. students.photo holds the
-- photo's address in the private upload folder ("/files/photos-....jpg"), shown on the pupil's record and on
-- report cards, and copied into school backups (model/backup/exportCatalog.js FILE_COLUMNS).

IF COL_LENGTH('dbo.students', 'photo') IS NULL
    ALTER TABLE dbo.students ADD photo NVARCHAR(200) NULL;
