-- Per-slip Payroll submission (#494, ADR-0039).
--
-- `submitted_at` is the accrual boundary: only a submitted Payroll Slip is the
-- recorded slip, published to its Employee, payable, and allocatable. NULL is a
-- draft that stays private to payroll readers. `submitted_by` is the session
-- User Account that submitted it, so the recorded figure is attributable.
--
-- Historical slips keep `submitted_at IS NULL`; their self-service visibility
-- stays the grandfathered "month has no Payroll Run row" rule instead of being
-- backfilled with invented submission evidence.
ALTER TABLE `payroll_slips`
  ADD COLUMN `submitted_at` datetime DEFAULT NULL
    COMMENT 'UTC time the Payroll Slip was submitted; NULL is a draft (#494)'
    AFTER `priced_from`,
  ADD COLUMN `submitted_by` int(11) DEFAULT NULL
    COMMENT 'User Account that submitted the Payroll Slip (#494)'
    AFTER `submitted_at`,
  ADD KEY `idx_payroll_slip_submission` (`month`, `submitted_at`),
  ADD CONSTRAINT `payroll_slips_submitted_by_fk`
    FOREIGN KEY (`submitted_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT;
