-- Explicit Pay Basis terms on the existing Salary Profiles table (#504).
--
-- Additive only: `employee_salary_profile`, its rows, and its dated-revision
-- history stay in place. Every new column is nullable and starts empty, so
-- existing agreements read as missing pay terms. Nothing is backfilled and
-- no wage is inferred from monthly CTC (`employer_cost`), a legacy gross, or
-- a legacy hourly rate.
--
-- `pay_basis` is 'monthly' or 'hourly', chosen independently of Salary Type.
-- The selected basis carries its amount (`monthly_earnings` or
-- `hourly_wage`); `overtime_rate` is the separate full rate for one
-- overtime hour.
ALTER TABLE `employee_salary_profile`
  ADD COLUMN `pay_basis` varchar(20) DEFAULT NULL,
  ADD COLUMN `monthly_earnings` decimal(12,2) DEFAULT NULL,
  ADD COLUMN `hourly_wage` decimal(12,2) DEFAULT NULL,
  ADD COLUMN `overtime_rate` decimal(12,2) DEFAULT NULL;
