-- Monthly Timesheet submissions are the Employee's deliberate payroll record.
-- One row is one submitted version of an Employee's IST month. Rows are
-- append-only: a resubmission inserts the next `version` and marks the
-- replaced row `superseded`; a row that payroll already recorded stays
-- `payrolled` so an existing Payroll Slip never follows a source correction.
--
-- `payable_hours` and `evidence` freeze the exact pay-relevant figures the
-- Employee reviewed. Payable Hours are effective Daily Entries (historical
-- Daily Activity Entries plus Work Period slices) and never attendance-derived
-- hours. `evidence` is JSON text validated at this boundary; payroll reads the
-- stored version instead of re-deriving the live Timesheet.
--
-- Combined #486 + #501 table: the Frappe calculation (#501) reads the same
-- stored version through its revision-checked evidence model, so `revision`
-- (SHA-256 of the evidence payload) and `submitted_at_ms` stand beside the
-- lifecycle columns (`status`, `payroll_slip_id`, `payrolled_at`) the
-- per-slip submission lifecycle (#486) consumes and withdraws. One row per
-- submitted version serves both calculators; there is no second table.
CREATE TABLE `employee_timesheet_submissions` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'First day of the IST payroll month',
  `version` int(11) NOT NULL COMMENT 'Append-only submitted version, starting at 1',
  `status` enum('submitted','superseded','payrolled') NOT NULL DEFAULT 'submitted'
    COMMENT 'submitted = current and payable; superseded = replaced before payroll; payrolled = consumed by a submitted Payroll Slip',
  `payable_hours` decimal(16,9) unsigned NOT NULL COMMENT 'Exact Payable Hours total',
  `revision` char(64) NOT NULL COMMENT 'SHA-256 hex of the evidence payload the Employee reviewed',
  `evidence` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL
    COMMENT 'JSON snapshot of the recorded entries and contributing assignments',
  `submitted_by` int(11) NOT NULL COMMENT 'User Account that submitted; derived from the session',
  `submitted_at` datetime NOT NULL COMMENT 'UTC submission time',
  `submitted_at_ms` bigint unsigned NOT NULL COMMENT 'Submission time as epoch milliseconds (Frappe provenance)',
  `payroll_slip_id` int(11) DEFAULT NULL COMMENT 'Payroll Slip whose submitted wages consumed this version',
  `payrolled_at` datetime DEFAULT NULL COMMENT 'UTC time the Payroll Slip recorded this version',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_employee_timesheet_submission_version` (`employee_id`,`month`,`version`),
  KEY `idx_employee_timesheet_submission_month_status` (`month`,`status`),
  KEY `idx_employee_timesheet_submission_payroll_slip` (`payroll_slip_id`),
  CONSTRAINT `employee_timesheet_submissions_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `employee_timesheet_submissions_submitter_fk`
    FOREIGN KEY (`submitted_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `employee_timesheet_submissions_payroll_slip_fk`
    FOREIGN KEY (`payroll_slip_id`) REFERENCES `payroll_slips` (`id`)
    ON DELETE RESTRICT,
  CONSTRAINT `employee_timesheet_submissions_month_first_day`
    CHECK (DAYOFMONTH(`month`) = 1),
  CONSTRAINT `employee_timesheet_submissions_version_positive`
    CHECK (`version` > 0),
  CONSTRAINT `employee_timesheet_submissions_evidence_json`
    CHECK (JSON_VALID(`evidence`)),
  CONSTRAINT `employee_timesheet_submissions_payrolled_slip`
    CHECK (`status` <> 'payrolled' OR `payroll_slip_id` IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Append-only monthly Timesheet submission versions for payroll';
