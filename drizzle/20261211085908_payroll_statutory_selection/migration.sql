-- Custom SQL migration file, put your code below! --
-- Separate #501-owned table; the legacy employee_salary_profile table is untouched.
-- Starts empty on purpose: no selection is seeded or defaulted. A row must be
-- recorded explicitly (one effective window per company per date, reviewed by a
-- session user) before the statutory-selection resolver can price a period.
-- Each row also records the company's verified Payroll Period start/end
-- (required), which the reader consumes by default for that company.
-- Attribution follows the statutory-evidence reviewed-meta pattern
-- (reviewed_by / reviewed_at / version / review_history) instead of widening
-- the payroll audit enum, so no existing table is altered.
CREATE TABLE IF NOT EXISTS `payroll_statutory_selections` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `company_key` VARCHAR(100) NOT NULL,
  `effective_from` DATE NOT NULL,
  `effective_to` DATE NULL,
  `payroll_period_start_date` DATE NOT NULL,
  `payroll_period_end_date` DATE NOT NULL,
  `tax_slab_name` VARCHAR(100) NOT NULL,
  `taxable_earning_codes` JSON NOT NULL,
  `tds_component_code` VARCHAR(64) NOT NULL,
  `tds_precision` TINYINT NOT NULL,
  `tds_depends_on_payment_days` TINYINT(1) NOT NULL,
  `component_names` JSON NOT NULL,
  `reviewed_by` INT NOT NULL,
  `reviewed_at` DATETIME(3) NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `review_history` JSON NOT NULL DEFAULT ('[]'),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_statutory_selection_from_version` (`company_key`, `effective_from`, `version`),
  KEY `idx_statutory_selection_company_effective` (`company_key`, `effective_from`, `effective_to`),
  CONSTRAINT `statutory_selection_range`
    CHECK (`effective_to` IS NULL OR `effective_to` >= `effective_from`),
  CONSTRAINT `statutory_selection_payroll_period_range`
    CHECK (`payroll_period_end_date` >= `payroll_period_start_date`),
  CONSTRAINT `statutory_selection_precision`
    CHECK (`tds_precision` >= 0 AND `tds_precision` <= 6),
  CONSTRAINT `statutory_selection_taxable_codes_array`
    CHECK (JSON_TYPE(`taxable_earning_codes`) = 'ARRAY'),
  CONSTRAINT `statutory_selection_component_names_object`
    CHECK (JSON_TYPE(`component_names`) = 'OBJECT')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
