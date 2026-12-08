-- Record the agreed Pay Basis and its proration evidence on a Payroll Slip
-- (#490, ADR-0039).
--
-- A slip priced from an Agreed Monthly Gross must keep the amount it started
-- from and why the month was partial: the HR working days of the month, the
-- working days inside the employment window, and the confirmed unpaid leave
-- fraction. NULL pay_basis means the slip was priced by the legacy
-- CTC × Logged Hours formula (ADR-0010) and is never repriced.
ALTER TABLE `payroll_slips`
  ADD COLUMN `pay_basis` varchar(16) DEFAULT NULL COMMENT 'monthly | hourly; NULL keeps the legacy CTC formula' AFTER `salary_type`,
  ADD COLUMN `agreed_monthly_gross` decimal(12,2) DEFAULT NULL COMMENT 'Agreed Monthly Gross the slip was priced from' AFTER `pay_basis`,
  ADD COLUMN `agreed_hourly_wage` decimal(12,2) DEFAULT NULL COMMENT 'Agreed Hourly Wage recorded for the agreement' AFTER `agreed_monthly_gross`,
  ADD COLUMN `month_working_days` decimal(6,2) DEFAULT NULL COMMENT 'HR working days in the payroll month' AFTER `agreed_hourly_wage`,
  ADD COLUMN `employment_working_days` decimal(6,2) DEFAULT NULL COMMENT 'HR working days inside the employment window' AFTER `month_working_days`,
  ADD COLUMN `unpaid_leave_days` decimal(6,2) DEFAULT NULL COMMENT 'Confirmed unpaid leave working days applied' AFTER `employment_working_days`,
  ADD COLUMN `paid_working_days` decimal(6,2) DEFAULT NULL COMMENT 'Working days that priced the monthly base' AFTER `unpaid_leave_days`;
