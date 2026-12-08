-- Record the submitted Timesheet version an hourly Payroll Slip priced
-- (#492, ADR-0039).
--
-- `payable_hours` keeps the exact DECIMAL(12,4) figure the Employee submitted;
-- money is rounded once after multiplying by Agreed Hourly Wage, never by
-- rounding hours to 2dp first. `timesheet_submission_id` and
-- `timesheet_submission_version` are the stable reference #493 compares to
-- detect a stale draft. They intentionally carry no foreign key: the
-- submission row already references the submitted Payroll Slip, and a draft
-- consumes nothing until #494's submission transition. NULL means the slip was
-- not priced from a Timesheet (legacy CTC or monthly agreement).
ALTER TABLE `payroll_slips`
  ADD COLUMN `payable_hours` decimal(12,4) DEFAULT NULL COMMENT 'Submitted Timesheet Payable Hours an hourly slip priced' AFTER `paid_working_days`,
  ADD COLUMN `timesheet_submission_id` int(11) DEFAULT NULL COMMENT 'Timesheet submission version the slip priced; stable reference for stale detection (#493)' AFTER `payable_hours`,
  ADD COLUMN `timesheet_submission_version` int(11) DEFAULT NULL COMMENT 'Submission version number recorded with the slip' AFTER `timesheet_submission_id`,
  ADD KEY `idx_payroll_slip_timesheet_submission` (`timesheet_submission_id`);
