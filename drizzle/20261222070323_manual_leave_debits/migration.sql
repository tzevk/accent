-- Leave that HR marks directly in the attendance grid now draws on the balance.
-- These columns record the exact debit on the attendance row, so changing the
-- day later returns the same days to the same leave type. Existing rows stay
-- NULL: leave marked before this change was never charged and is not charged now.
ALTER TABLE `employee_attendance`
  ADD COLUMN `manual_leave_type_id` INT NULL,
  ADD COLUMN `manual_balance_days` DECIMAL(3,1) NULL;
