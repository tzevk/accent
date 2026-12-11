-- Custom SQL migration file, put your code below! --
-- Durable provenance for newly calculated Payroll Slips (#501, ADR-0040/0009/0036).
-- No foreign key to payroll_slips by design: hard-deleting a draft slip must
-- not erase this evidence or the recorded payroll-use protection. No
-- historical backfill; employee_salary_profile is untouched.
CREATE TABLE `payroll_slip_provenance` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `slip_id` INT NOT NULL,
  `employee_id` INT NOT NULL,
  `month` DATE NOT NULL,
  `provenance_version` INT UNSIGNED NOT NULL,
  `calculator_id` VARCHAR(64) NOT NULL,
  `calculator_version` INT UNSIGNED NOT NULL,
  `agreement_id` INT NOT NULL,
  `agreement_version` INT UNSIGNED NOT NULL,
  `timesheet_submission_id` VARCHAR(36) NULL,
  `timesheet_revision` CHAR(64) NULL,
  `payload` JSON NOT NULL,
  `recorded_by` INT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payroll_slip_provenance_slip` (`slip_id`),
  KEY `idx_payroll_slip_provenance_employee_month` (`employee_id`, `month`),
  KEY `idx_payroll_slip_provenance_agreement` (`agreement_id`, `agreement_version`),
  CONSTRAINT `payroll_slip_provenance_version` CHECK (`provenance_version` > 0),
  CONSTRAINT `payroll_slip_provenance_calculator_version` CHECK (`calculator_version` > 0),
  CONSTRAINT `payroll_slip_provenance_agreement_version` CHECK (`agreement_version` > 0),
  CONSTRAINT `payroll_slip_provenance_timesheet_pair`
    CHECK ((`timesheet_submission_id` IS NULL) = (`timesheet_revision` IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
