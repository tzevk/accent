-- HR-reviewed income-tax opening figures per employee and India tax
-- period (#512). One row per employee per financial year (April 1):
-- the taxable earnings and tax deducted before Accent-recorded Payroll
-- Slips in the period, other-source income, the chosen pinned tax slab,
-- a reviewed TDS exemption flag, and the last month the opening figures
-- cover. A NULL amount means the
-- figure is missing and blocks the affected draft by name; an explicit
-- 0.00 is recorded evidence and prices normally. Amounts are never
-- inferred: generation sums this row with the period's recorded slips.
CREATE TABLE `payroll_tax_openings` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `tax_period_start` date NOT NULL,
  `tax_slab_name` varchar(120) DEFAULT NULL,
  `opening_taxable_earnings` decimal(14,2) DEFAULT NULL,
  `opening_tax_deducted` decimal(14,2) DEFAULT NULL,
  `other_incomes` decimal(14,2) DEFAULT NULL,
  `tds_exempt` tinyint(1) NOT NULL DEFAULT 0,
  `opening_through_month` date DEFAULT NULL,
  `note` varchar(500) DEFAULT NULL,
  `recorded_by` int(11) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_payroll_tax_opening_period` (`employee_id`, `tax_period_start`),
  KEY `idx_payroll_tax_openings_period` (`employee_id`, `tax_period_start`),
  CONSTRAINT `payroll_tax_openings_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `payroll_tax_openings_recorder_fk`
    FOREIGN KEY (`recorded_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payroll_tax_openings_period_chk`
    CHECK (MONTH(`tax_period_start`) = 4 AND DAYOFMONTH(`tax_period_start`) = 1),
  CONSTRAINT `payroll_tax_openings_taxable_chk`
    CHECK (`opening_taxable_earnings` IS NULL OR `opening_taxable_earnings` >= 0),
  CONSTRAINT `payroll_tax_openings_deducted_chk`
    CHECK (`opening_tax_deducted` IS NULL OR `opening_tax_deducted` >= 0),
  CONSTRAINT `payroll_tax_openings_other_chk`
    CHECK (`other_incomes` IS NULL OR `other_incomes` >= 0),
  CONSTRAINT `payroll_tax_openings_through_chk`
    CHECK (
      `opening_through_month` IS NULL
      OR DAYOFMONTH(`opening_through_month`) = 1
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
