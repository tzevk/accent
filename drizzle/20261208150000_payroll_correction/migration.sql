-- Payroll Correction and Additional Salary (#495, ADR-0039).
--
-- After a Payroll Slip is submitted, a verified mistake is corrected without
-- reopening the month. `payroll_corrections` records the published source slip,
-- one affected earning/deduction component, a signed amount, the reason and
-- evidence, and the first later open payroll month it targets. The source slip,
-- its Timesheet, and its recorded figures are never edited.
--
-- `payroll_additional_salaries` is the one line created with each correction and
-- applied at most once by a later Payroll Slip (#496). `settlement_state` marks
-- a former/inactive Employee's line as `finance_settlement`: it stays pending
-- and no later payroll run may reserve or attach it.
--
-- `payroll_slip_adjustments` records the applied line on the destination slip,
-- including its source month, so the later slip shows the adjustment separately
-- from its own priced components (#496 writes it).
CREATE TABLE `payroll_corrections` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `payroll_slip_id` int(11) NOT NULL
    COMMENT 'Published source Payroll Slip; never edited by the correction',
  `employee_id` int(11) NOT NULL,
  `source_month` date NOT NULL COMMENT 'Payroll month of the source slip',
  `component` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'payroll_slips earning/deduction column key the correction affects',
  `component_kind` enum('earning','deduction') NOT NULL,
  `amount` decimal(12,2) NOT NULL
    COMMENT 'Signed delta to the component: positive adds, negative reverses',
  `currency` char(3) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'INR',
  `reason` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `evidence` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('pending','applied','cancelled') NOT NULL DEFAULT 'pending',
  `destination_month` date NOT NULL
    COMMENT 'First later open payroll month the linked line targets',
  `idempotency_key` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `created_by` int(11) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `applied_at` datetime DEFAULT NULL,
  `cancelled_at` datetime DEFAULT NULL,
  `cancelled_reason` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_payroll_correction_idempotency` (`idempotency_key`),
  KEY `idx_payroll_correction_slip` (`payroll_slip_id`),
  KEY `idx_payroll_correction_employee` (`employee_id`),
  KEY `idx_payroll_correction_status_destination` (`status`, `destination_month`),
  CONSTRAINT `payroll_corrections_slip_fk`
    FOREIGN KEY (`payroll_slip_id`) REFERENCES `payroll_slips` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `payroll_corrections_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `payroll_corrections_created_by_fk`
    FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `payroll_corrections_amount_nonzero` CHECK (`amount` <> 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Payroll Correction against one published Payroll Slip (#495)';
--> statement-breakpoint

CREATE TABLE `payroll_additional_salaries` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `payroll_correction_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `destination_month` date NOT NULL
    COMMENT 'Earliest later open payroll month chosen when the correction was recorded',
  `component` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `component_kind` enum('earning','deduction') NOT NULL,
  `amount` decimal(12,2) NOT NULL COMMENT 'Signed delta to the component',
  `currency` char(3) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'INR',
  `status` enum('pending','reserved','applied','cancelled') NOT NULL DEFAULT 'pending',
  `settlement_state` enum('payroll','finance_settlement') NOT NULL DEFAULT 'payroll'
    COMMENT 'finance_settlement lines are never attached to a later payroll slip',
  `settlement_reason` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `reserved_slip_id` int(11) DEFAULT NULL,
  `applied_slip_id` int(11) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `reserved_at` datetime DEFAULT NULL,
  `applied_at` datetime DEFAULT NULL,
  `cancelled_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_additional_salary_correction` (`payroll_correction_id`),
  KEY `idx_additional_salary_applied_slip` (`applied_slip_id`),
  KEY `idx_additional_salary_destination` (`destination_month`, `status`, `settlement_state`),
  KEY `idx_additional_salary_employee` (`employee_id`),
  CONSTRAINT `additional_salaries_correction_fk`
    FOREIGN KEY (`payroll_correction_id`) REFERENCES `payroll_corrections` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `additional_salaries_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `additional_salaries_reserved_slip_fk`
    FOREIGN KEY (`reserved_slip_id`) REFERENCES `payroll_slips` (`id`) ON DELETE SET NULL,
  CONSTRAINT `additional_salaries_applied_slip_fk`
    FOREIGN KEY (`applied_slip_id`) REFERENCES `payroll_slips` (`id`) ON DELETE SET NULL,
  CONSTRAINT `additional_salaries_amount_nonzero` CHECK (`amount` <> 0),
  CONSTRAINT `additional_salaries_settlement_reason`
    CHECK (`settlement_state` <> 'finance_settlement' OR `settlement_reason` IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Additional Salary line created by a Payroll Correction (#495/#496)';
--> statement-breakpoint

CREATE TABLE `payroll_slip_adjustments` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `payroll_slip_id` int(11) NOT NULL COMMENT 'Destination Payroll Slip the line applies to',
  `additional_salary_id` int(11) NOT NULL,
  `component` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `component_kind` enum('earning','deduction') NOT NULL,
  `amount` decimal(12,2) NOT NULL,
  `source_month` date NOT NULL,
  `applied_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_slip_adjustment_additional_salary` (`additional_salary_id`),
  KEY `idx_slip_adjustment_slip` (`payroll_slip_id`),
  CONSTRAINT `slip_adjustments_slip_fk`
    FOREIGN KEY (`payroll_slip_id`) REFERENCES `payroll_slips` (`id`) ON DELETE CASCADE,
  CONSTRAINT `slip_adjustments_additional_salary_fk`
    FOREIGN KEY (`additional_salary_id`) REFERENCES `payroll_additional_salaries` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `slip_adjustments_amount_nonzero` CHECK (`amount` <> 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Additional Salary line recorded on a destination Payroll Slip (#496)';
