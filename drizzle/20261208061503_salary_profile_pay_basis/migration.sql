-- Agreed Pay Basis on a dated Salary Profile (#489).
--
-- A NULL Pay Basis means the agreement predates explicit pay terms: payroll
-- keeps its existing formula and no amount is inferred from CTC or a legacy
-- gross. The matching amount belongs to the selected basis; the other amount
-- stays NULL so the inactive term cannot be read as applicable.
ALTER TABLE `employee_salary_profile`
  ADD COLUMN `pay_basis` varchar(16) DEFAULT NULL COMMENT 'monthly | hourly; NULL keeps the legacy formula' AFTER `salary_type`,
  ADD COLUMN `agreed_monthly_gross` decimal(12,2) DEFAULT NULL COMMENT 'Agreed earnings for a full payable month (monthly basis)' AFTER `pay_basis`,
  ADD COLUMN `agreed_hourly_wage` decimal(12,2) DEFAULT NULL COMMENT 'Agreed wage per Payable Hour (hourly basis)' AFTER `agreed_monthly_gross`,
  ADD CONSTRAINT `chk_employee_salary_profile_pay_terms` CHECK (
    (`pay_basis` IS NULL AND `agreed_monthly_gross` IS NULL AND `agreed_hourly_wage` IS NULL)
    OR (`pay_basis` = 'monthly' AND `agreed_monthly_gross` IS NOT NULL AND `agreed_hourly_wage` IS NULL)
    OR (`pay_basis` = 'hourly' AND `agreed_hourly_wage` IS NOT NULL AND `agreed_monthly_gross` IS NULL)
  );
