-- Signed payroll adjustments from a paid slip into a later open month (#515).
--
-- Additive only: every existing Payroll Slip and its recorded amounts stay
-- in place. One row traces one correction: the original PAID slip it
-- corrects (never rewritten), the same employee, the later target month,
-- the signed amount, the reason, and the actor who recorded it. A row
-- starts pending (applied_slip_id NULL); the generation transaction that
-- prices it into the target month's slip marks it applied to that slip in
-- the same transaction, so retries, rollbacks and draft regeneration can
-- neither lose nor duplicate it — regeneration detaches and re-applies.
-- `idempotency_key` is the client's replay guard: the unique key makes a
-- concurrent duplicate insert the existing row instead of a second one.
-- Deleting a slip that adjustments point at is RESTRICTed: every delete
-- path must explicitly detach (null both applied columns) first, which
-- also keeps the paired applied_slip_id/applied_at check valid — a veto
-- on the FK action itself (e.g. SET NULL) would fight that same check.
--
-- `payroll_slips.adjustment_amount` is the signed sum priced into that
-- slip, already inside its gross/total_earnings: readers show it as a
-- separate line and never add it again. Existing slips read 0.
CREATE TABLE `payroll_adjustments` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `original_slip_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `target_month` date NOT NULL,
  `amount` decimal(12,2) NOT NULL,
  `reason` varchar(500) NOT NULL,
  `created_by` int(11) NOT NULL,
  `idempotency_key` varchar(80) DEFAULT NULL,
  `applied_slip_id` int(11) DEFAULT NULL,
  `applied_at` timestamp NULL DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_payroll_adjustments_idempotency` (`idempotency_key`),
  KEY `idx_payroll_adjustments_target` (`employee_id`, `target_month`, `applied_slip_id`),
  KEY `idx_payroll_adjustments_original` (`original_slip_id`),
  CONSTRAINT `payroll_adjustments_original_fk`
    FOREIGN KEY (`original_slip_id`) REFERENCES `payroll_slips` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payroll_adjustments_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payroll_adjustments_creator_fk`
    FOREIGN KEY (`created_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payroll_adjustments_applied_fk`
    FOREIGN KEY (`applied_slip_id`) REFERENCES `payroll_slips` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `payroll_adjustments_amount_chk`
    CHECK (`amount` <> 0),
  CONSTRAINT `payroll_adjustments_reason_chk`
    CHECK (CHAR_LENGTH(`reason`) > 0),
  CONSTRAINT `payroll_adjustments_applied_chk`
    CHECK ((`applied_slip_id` IS NULL) = (`applied_at` IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

ALTER TABLE `payroll_slips`
  ADD COLUMN `adjustment_amount` decimal(12,2) NOT NULL DEFAULT 0.00;
