-- Draft Payroll Slip review, edit, and recalculation (#493, ADR-0039).
--
-- `priced_from` is the evidence a draft was priced from: the selected salary
-- agreement (id, source, effective date, agreed terms), the submitted Timesheet
-- version and Payable Hours an hourly slip consumed, the employment window, and
-- the attendance/proration evidence a monthly slip used. A later pay-relevant
-- source change is compared against this snapshot to flag only that Employee's
-- draft stale. NULL means the slip predates provenance and cannot be proven
-- stale from evidence it does not have.
ALTER TABLE `payroll_slips`
  ADD COLUMN `priced_from` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL
    COMMENT 'JSON sources the draft was priced from, used for stale detection (#493)'
    AFTER `timesheet_submission_version`,
  ADD CONSTRAINT `payroll_slips_priced_from_json`
    CHECK (`priced_from` IS NULL OR JSON_VALID(`priced_from`));
--> statement-breakpoint

-- One widening for the #486 payroll lifecycle vocabulary (#493 owns it so
-- #494–#497 do not each ALTER the same enum):
--   edit_component, recalculate  — draft review (#493)
--   submit                       — per-slip submission (#494)
--   apply_additional_salary      — Additional Salary application (#496)
--   withdraw_review              — review withdrawal (#494/#497)
-- and the entities those actions will name. Existing members are all kept:
-- historical rows already use them.
ALTER TABLE `payroll_audit_logs`
  MODIFY COLUMN `entity_type`
    enum('salary_structure','daily_work_hours','attendance','employee_loan','payroll_run','employee_payroll','statutory_payment','manual_override','salary_profile','payroll_slip','component_rate','payroll_correction','additional_salary','project_work_review') NOT NULL,
  MODIFY COLUMN `action`
    enum('create','update','delete','approve','reject','finalize','lock','reopen','correct','revise','cancel','edit_component','recalculate','submit','apply_additional_salary','withdraw_review') NOT NULL;
