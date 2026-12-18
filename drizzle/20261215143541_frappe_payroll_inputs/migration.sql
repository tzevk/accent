-- Reviewed Frappe payroll inputs (ADR-0040). The legacy
-- `employee_salary_profile` table stays read-only under its current name:
-- this migration copies its agreement identities into the separate reviewed
-- table as unreviewed rows (terms/config NULL) and never mutates a legacy row.
CREATE TABLE IF NOT EXISTS `frappe_salary_profiles` (
  `profile_id` int(11) NOT NULL COMMENT 'Canonical employee_salary_profile.id',
  `employee_id` int(11) NOT NULL,
  `terms` json DEFAULT NULL COMMENT 'Reviewed FrappePayTerms; NULL = unreviewed',
  `india` json DEFAULT NULL COMMENT 'Reviewed FrappeIndiaConfig; NULL = disabled',
  `income_tax` json DEFAULT NULL COMMENT 'Reviewed stored income-tax config; NULL = disabled',
  `reviewed_by` int(11) DEFAULT NULL COMMENT 'Session user who last reviewed the row',
  `reviewed_at` timestamp NULL DEFAULT NULL,
  `canonical_updated_at` timestamp NULL DEFAULT NULL COMMENT 'employee_salary_profile.updated_at captured at review; later canonical changes stale the review',
  `timeline_version` int(11) DEFAULT NULL COMMENT 'Salary timeline version captured at review under the Employee lock',
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`profile_id`),
  KEY `idx_frappe_salary_profiles_employee` (`employee_id`),
  CONSTRAINT `frappe_salary_profiles_profile_fk`
    FOREIGN KEY (`profile_id`) REFERENCES `employee_salary_profile` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `frappe_salary_profiles_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `frappe_salary_profiles_reviewer_fk`
    FOREIGN KEY (`reviewed_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

-- Copy every existing canonical agreement as an unreviewed record. Recorded
-- terms stay blank: legacy amounts never supply missing monthly earnings or
-- an hourly wage, and a missing/unreviewed row blocks new-mode slips.
INSERT IGNORE INTO `frappe_salary_profiles` (`profile_id`, `employee_id`)
SELECT `id`, `employee_id` FROM `employee_salary_profile`;
--> statement-breakpoint

-- One approved Payable Hours snapshot per Employee and month. The row is
-- created from canonical `logged_activity_assignments` time on the server;
-- an explicit zero is a valid submitted total. `source` keeps the
-- contributing assignment identities and durations that produced the total.
CREATE TABLE IF NOT EXISTS `frappe_payroll_timesheet_approvals` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `profile_id` int(11) NOT NULL COMMENT 'Reviewed frappe_salary_profiles.profile_id the approval was calculated for',
  `month` date NOT NULL COMMENT 'Payroll month (YYYY-MM-01)',
  `total_hours` decimal(10,2) NOT NULL COMMENT 'Server-calculated canonical hours; explicit zero is valid',
  `source` json NOT NULL COMMENT 'Server snapshot of contributing logged_activity_assignments rows',
  `approved_by` int(11) NOT NULL COMMENT 'Session user who approved the snapshot',
  `approved_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_frappe_timesheet_approvals_employee_month` (`employee_id`, `month`),
  KEY `idx_frappe_timesheet_approvals_profile_month` (`profile_id`, `month`),
  CONSTRAINT `frappe_timesheet_approvals_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `frappe_timesheet_approvals_profile_fk`
    FOREIGN KEY (`profile_id`) REFERENCES `frappe_salary_profiles` (`profile_id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `frappe_timesheet_approvals_approver_fk`
    FOREIGN KEY (`approved_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `frappe_timesheet_approvals_nonnegative_hours`
    CHECK (`total_hours` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

-- Full pricing/terms evidence for new-mode slips (NULL on every legacy slip),
-- and fractional working days for half holidays in the new calculation.
ALTER TABLE `payroll_slips`
  ADD COLUMN `frappe_snapshot` json DEFAULT NULL
    COMMENT 'Full Frappe pricing/terms evidence for new-mode slips; NULL for legacy slips',
  ADD COLUMN `frappe_submitted_at` datetime(3) DEFAULT NULL
    COMMENT 'Per-slip submission; NULL for drafts, cancelled slips and legacy slips',
  MODIFY COLUMN `standard_working_days` decimal(6,2) DEFAULT 26
    COMMENT 'Working days in month; fractional for half holidays';
--> statement-breakpoint

CREATE TABLE `frappe_payroll_corrections` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `source_slip_id` int(11) NOT NULL,
  `source_month` date NOT NULL,
  `component_name` varchar(100) NOT NULL,
  `component_abbreviation` varchar(50) DEFAULT NULL,
  `component_type` enum('earning','deduction') NOT NULL,
  `component_taxable` tinyint(1) NOT NULL DEFAULT 1,
  `amount` decimal(14,2) NOT NULL,
  `target_month` date NOT NULL,
  `status` enum('pending','consumed','pending_former_employee') NOT NULL DEFAULT 'pending',
  `idempotency_key` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `payload_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `reason` varchar(500) NOT NULL,
  `recorded_by` int(11) NOT NULL,
  `recorded_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `consumed_by_slip_id` int(11) DEFAULT NULL,
  `consumed_at` timestamp NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_frappe_correction_idempotency` (`idempotency_key`),
  KEY `idx_frappe_correction_target` (`target_month`, `status`, `employee_id`),
  CONSTRAINT `frappe_correction_employee_fk` FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`),
  CONSTRAINT `frappe_correction_source_fk` FOREIGN KEY (`source_slip_id`) REFERENCES `payroll_slips` (`id`),
  CONSTRAINT `frappe_correction_target_fk` FOREIGN KEY (`consumed_by_slip_id`) REFERENCES `payroll_slips` (`id`),
  CONSTRAINT `frappe_correction_actor_fk` FOREIGN KEY (`recorded_by`) REFERENCES `users` (`id`),
  CONSTRAINT `frappe_correction_amount_nonzero` CHECK (`amount` <> 0),
  CONSTRAINT `frappe_correction_later_month` CHECK (`target_month` > `source_month`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

CREATE TABLE `frappe_payroll_journals` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `reference` varchar(64) NOT NULL,
  `kind` varchar(32) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'posted',
  `revision` int(11) NOT NULL DEFAULT 1,
  `month` date NOT NULL,
  `posting_date` date NOT NULL,
  `payment_date` date DEFAULT NULL,
  `payload_hash` char(64) NOT NULL,
  `payload` json NOT NULL,
  `total_debit` decimal(14,2) NOT NULL,
  `total_credit` decimal(14,2) NOT NULL,
  `slip_count` int(11) NOT NULL,
  `created_by` int(11) DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_frappe_payroll_journals_reference` (`reference`),
  KEY `idx_frappe_payroll_journals_month_status` (`month`,`status`),
  CONSTRAINT `frappe_payroll_journals_creator_fk` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`),
  CONSTRAINT `frappe_payroll_journals_balanced_chk` CHECK (`total_debit` = `total_credit`),
  CONSTRAINT `frappe_payroll_journals_status_chk` CHECK (`status` IN ('posted', 'cancelled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
