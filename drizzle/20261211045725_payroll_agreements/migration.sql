CREATE TABLE IF NOT EXISTS `payroll_agreements` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `employee_id` INT NOT NULL,
  `legacy_profile_id` INT NULL,
  `legacy_snapshot` JSON NULL,
  `effective_from` DATE NULL,
  `effective_to` DATE NULL,
  `is_eligible` TINYINT(1) NOT NULL DEFAULT 1,
  `terms` JSON NULL,
  `reviewed_by` INT NULL,
  `reviewed_at` DATETIME(3) NULL,
  `version` INT NOT NULL DEFAULT 1,
  `review_history` JSON NOT NULL DEFAULT ('[]'),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payroll_agreement_legacy_profile` (`legacy_profile_id`),
  KEY `idx_payroll_agreement_effective` (`employee_id`, `is_eligible`, `effective_from`, `effective_to`),
  CONSTRAINT `payroll_agreement_source_pair`
    CHECK ((`legacy_profile_id` IS NULL) = (`legacy_snapshot` IS NULL)),
  CONSTRAINT `payroll_agreement_review_pair`
    CHECK (
      (`terms` IS NULL AND `reviewed_by` IS NULL AND `reviewed_at` IS NULL)
      OR (`terms` IS NOT NULL AND `reviewed_by` IS NOT NULL AND `reviewed_at` IS NOT NULL AND `effective_from` IS NOT NULL)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
