-- Harden salary profiles and personal identifiers for future payroll data.
-- Additive constraints and indexes only; no existing rows are rewritten.
--
-- These constraints keep the rules that new Payroll Run pricing relies on
-- from drifting at the table boundary:
--   * a Pay Basis can never be half-recorded or carry the wrong basis amount;
--   * approval/eligibility flags stay 0/1 and statutory state/gender evidence
--     stays within the canonical vocabulary the statutory engine supports;
--   * money and TDS percentages remain valid non-negative values;
--   * personal identifiers used by payroll/statutory reporting stay unique
--     after trimming and case normalization (NULL and blank stay unconstrained).

ALTER TABLE `employee_salary_profile`
  ADD CONSTRAINT `chk_employee_salary_profile_pay_basis`
    CHECK (`pay_basis` IS NULL OR `pay_basis` IN ('monthly', 'hourly')),
  ADD CONSTRAINT `chk_employee_salary_profile_pay_terms`
    CHECK (
      (`pay_basis` IS NULL AND `monthly_earnings` IS NULL AND `hourly_wage` IS NULL)
      OR (`pay_basis` = 'monthly' AND `monthly_earnings` IS NOT NULL AND `hourly_wage` IS NULL)
      OR (`pay_basis` = 'hourly' AND `hourly_wage` IS NOT NULL AND `monthly_earnings` IS NULL)
    ),
  ADD CONSTRAINT `chk_employee_salary_profile_effective_range`
    CHECK (`effective_to` IS NULL OR `effective_to` >= `effective_from`),
  ADD CONSTRAINT `chk_employee_salary_profile_employment_state`
    CHECK (
      `employment_state` IS NULL OR `employment_state` IN (
        'Andhra Pradesh',
        'Assam',
        'Bihar',
        'Chandigarh',
        'Chhattisgarh',
        'Delhi',
        'Goa',
        'Gujarat',
        'Haryana',
        'Jharkhand',
        'Karnataka',
        'Kerala',
        'Madhya Pradesh',
        'Maharashtra',
        'Meghalaya',
        'Odisha',
        'Punjab',
        'Sikkim',
        'Tamil Nadu',
        'Telangana',
        'Tripura',
        'West Bengal'
      )
    ),
  ADD CONSTRAINT `chk_employee_salary_profile_gender`
    CHECK (`employee_gender` IS NULL OR `employee_gender` IN ('Male', 'Female', 'Other')),
  ADD CONSTRAINT `chk_employee_salary_profile_flags`
    CHECK (
      (`is_active` IN (0, 1))
      AND (`is_manual_override` IN (0, 1))
      AND (`pf_applicable` IN (0, 1))
      AND (`esic_applicable` IN (0, 1))
      AND (`pt_applicable` IN (0, 1))
      AND (`mlwf_applicable` IN (0, 1))
      AND (`retention_applicable` IN (0, 1))
      AND (`bonus_applicable` IN (0, 1))
      AND (`monthly_bonus` IN (0, 1))
      AND (`incentive_applicable` IN (0, 1))
      AND (`insurance_applicable` IN (0, 1))
      AND (`eps_member` IS NULL OR `eps_member` IN (0, 1))
      AND (`contribute_on_actual_pf_wage` IS NULL OR `contribute_on_actual_pf_wage` IN (0, 1))
      AND (`is_person_with_disability` IS NULL OR `is_person_with_disability` IN (0, 1))
      AND (`lwf_exempted` IS NULL OR `lwf_exempted` IN (0, 1))
      AND (`pt_exempted` IS NULL OR `pt_exempted` IN (0, 1))
    ),
  ADD CONSTRAINT `chk_employee_salary_profile_nonnegative`
    CHECK (
      (`gross` IS NULL OR `gross` >= 0)
      AND (`gross_salary` IS NULL OR `gross_salary` >= 0)
      AND (`employer_cost` IS NULL OR `employer_cost` >= 0)
      AND (`basic_plus_da` IS NULL OR `basic_plus_da` >= 0)
      AND (`basic` IS NULL OR `basic` >= 0)
      AND (`da` IS NULL OR `da` >= 0)
      AND (`hra` IS NULL OR `hra` >= 0)
      AND (`conveyance` IS NULL OR `conveyance` >= 0)
      AND (`call_allowance` IS NULL OR `call_allowance` >= 0)
      AND (`other_allowances` IS NULL OR `other_allowances` >= 0)
      AND (`monthly_earnings` IS NULL OR `monthly_earnings` >= 0)
      AND (`hourly_wage` IS NULL OR `hourly_wage` >= 0)
      AND (`pf_employee` IS NULL OR `pf_employee` >= 0)
      AND (`esic_employee` IS NULL OR `esic_employee` >= 0)
      AND (`pf_employer` IS NULL OR `pf_employer` >= 0)
      AND (`esic_employer` IS NULL OR `esic_employer` >= 0)
      AND (`pt` IS NULL OR `pt` >= 0)
      AND (`mlwf` IS NULL OR `mlwf` >= 0)
      AND (`mlwf_employer` IS NULL OR `mlwf_employer` >= 0)
      AND (`retention` IS NULL OR `retention` >= 0)
      AND (`insurance` IS NULL OR `insurance` >= 0)
      AND (`bonus` IS NULL OR `bonus` >= 0)
      AND (`incentive` IS NULL OR `incentive` >= 0)
      AND (`daily_rate` IS NULL OR `daily_rate` >= 0)
      AND (`hourly_rate` IS NULL OR `hourly_rate` >= 0)
      AND (`contract_amount` IS NULL OR `contract_amount` >= 0)
      AND (`lumpsum_amount` IS NULL OR `lumpsum_amount` >= 0)
      AND (`loan_amount` IS NULL OR `loan_amount` >= 0)
      AND (`loan_amount_per_month` IS NULL OR `loan_amount_per_month` >= 0)
      AND (`loan_total_amount` IS NULL OR `loan_total_amount` >= 0)
      AND (`advance_amount` IS NULL OR `advance_amount` >= 0)
    ),
  ADD CONSTRAINT `chk_employee_salary_profile_tds_percentage`
    CHECK (`tds_percentage` IS NULL OR (`tds_percentage` >= 0 AND `tds_percentage` <= 100));
--> statement-breakpoint

ALTER TABLE `employees`
  ADD COLUMN `pan_normalized` varchar(20)
    GENERATED ALWAYS AS (NULLIF(UPPER(TRIM(`pan`)), '')) STORED,
  ADD COLUMN `esi_no_normalized` varchar(50)
    GENERATED ALWAYS AS (NULLIF(TRIM(`esi_no`), '')) STORED,
  ADD COLUMN `smartoffice_code_normalized` varchar(50)
    GENERATED ALWAYS AS (NULLIF(TRIM(`smartoffice_code`), '')) STORED,
  ADD UNIQUE KEY `uq_employees_pan_normalized` (`pan_normalized`),
  ADD UNIQUE KEY `uq_employees_esi_no_normalized` (`esi_no_normalized`),
  ADD UNIQUE KEY `uq_employees_smartoffice_code_normalized` (`smartoffice_code_normalized`);
