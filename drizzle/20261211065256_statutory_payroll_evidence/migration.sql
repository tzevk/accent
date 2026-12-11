CREATE TABLE IF NOT EXISTS `payroll_statutory_company_settings` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `company_key` VARCHAR(100) NOT NULL,
  `effective_from` DATE NULL,
  `effective_to` DATE NULL,
  `settings` JSON NULL,
  `reviewed_by` INT NULL,
  `reviewed_at` DATETIME(3) NULL,
  `version` INT NOT NULL DEFAULT 1,
  `review_history` JSON NOT NULL DEFAULT ('[]'),
  PRIMARY KEY (`id`),
  KEY `idx_statutory_company_effective` (`company_key`, `effective_from`, `effective_to`),
  CONSTRAINT `statutory_company_review_pair`
    CHECK (
      (`settings` IS NULL AND `reviewed_by` IS NULL AND `reviewed_at` IS NULL)
      OR (`settings` IS NOT NULL AND `reviewed_by` IS NOT NULL AND `reviewed_at` IS NOT NULL AND `effective_from` IS NOT NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `payroll_statutory_employee_eligibility` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `employee_id` INT NOT NULL,
  `effective_from` DATE NULL,
  `effective_to` DATE NULL,
  `eligibility` JSON NULL,
  `reviewed_by` INT NULL,
  `reviewed_at` DATETIME(3) NULL,
  `version` INT NOT NULL DEFAULT 1,
  `review_history` JSON NOT NULL DEFAULT ('[]'),
  PRIMARY KEY (`id`),
  KEY `idx_statutory_employee_effective` (`employee_id`, `effective_from`, `effective_to`),
  CONSTRAINT `statutory_employee_review_pair`
    CHECK (
      (`eligibility` IS NULL AND `reviewed_by` IS NULL AND `reviewed_at` IS NULL)
      OR (`eligibility` IS NOT NULL AND `reviewed_by` IS NOT NULL AND `reviewed_at` IS NOT NULL AND `effective_from` IS NOT NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `payroll_statutory_openings` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `employee_id` INT NOT NULL,
  `fiscal_year_start` DATE NOT NULL,
  `openings` JSON NOT NULL,
  `reviewed_by` INT NOT NULL,
  `reviewed_at` DATETIME(3) NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `review_history` JSON NOT NULL DEFAULT ('[]'),
  PRIMARY KEY (`id`),
  KEY `idx_statutory_opening_employee_fiscal_year` (`employee_id`, `fiscal_year_start`),
  CONSTRAINT `statutory_opening_fiscal_year_start`
    CHECK (MONTH(`fiscal_year_start`) = 4 AND DAY(`fiscal_year_start`) = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
