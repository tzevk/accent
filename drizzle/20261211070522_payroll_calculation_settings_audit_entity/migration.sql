-- Custom SQL migration file, put your code below! --
-- Allow the required payroll audit row for a recorded #501 calculation
-- settings decision to name its own table, instead of borrowing another
-- entity's type. The settings table itself is unchanged by this migration.
ALTER TABLE `payroll_audit_logs`
  MODIFY COLUMN `entity_type`
  enum('salary_structure','daily_work_hours','attendance','employee_loan','payroll_run','employee_payroll','statutory_payment','manual_override','salary_profile','payroll_slip','component_rate','payroll_calculation_settings') NOT NULL;
