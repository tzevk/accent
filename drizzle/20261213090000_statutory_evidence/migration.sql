-- India statutory evidence on Salary Profiles (#511).
--
-- Additive only: `employee_salary_profile`, its rows, and its dated
-- revision history stay in place. Every new column is nullable and
-- starts empty, so existing agreements carry no statutory evidence:
-- payroll drafts that need it (Professional Tax state, EPF/ESI wage
-- elections, exemptions) block by name until HR records it, instead of
-- pricing a guessed deduction. Nothing is backfilled and no evidence
-- is inferred from earnings or CTC. `pf_wage_ceiling` already exists
-- ('15000' = period statutory ceiling, 'actual' = actual PF wage);
-- the 2026-09-17 ceiling revision (₹15,000 -> ₹25,000) is applied by
-- period in src/server/payroll-drafts/statutory.ts, pinned against
-- upstream India Payroll 16.3.0 (2026-12-04).
ALTER TABLE `employee_salary_profile`
  ADD COLUMN `employment_state` varchar(64) DEFAULT NULL,
  ADD COLUMN `employee_gender` varchar(20) DEFAULT NULL,
  ADD COLUMN `date_of_birth` date DEFAULT NULL,
  ADD COLUMN `eps_member` tinyint(1) DEFAULT NULL,
  ADD COLUMN `contribute_on_actual_pf_wage` tinyint(1) DEFAULT NULL,
  ADD COLUMN `is_person_with_disability` tinyint(1) DEFAULT NULL,
  ADD COLUMN `lwf_exempted` tinyint(1) DEFAULT NULL,
  ADD COLUMN `pt_exempted` tinyint(1) DEFAULT NULL;
