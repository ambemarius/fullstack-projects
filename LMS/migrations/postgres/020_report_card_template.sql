-- PostgreSQL version of migrations/020_report_card_template.sql.
-- Report card template chosen by the school. Additive: one nullable column.
--   classic      the bilingual "STUDENT REPORT CARD | BULLETIN DE NOTES" (default when NULL)
--   anglophone   MINESEC layout in English
--   francophone  MINESEC layout in French
--   technical    MINESEC layout, bilingual, for technical schools
--   auto         anglophone for Anglophone-section classes, francophone for Francophone-section classes

ALTER TABLE report_card_settings ADD COLUMN card_template VARCHAR(20) NULL
    CONSTRAINT ck_report_card_settings_template CHECK (card_template IN ('classic', 'anglophone', 'francophone', 'technical', 'auto'));
