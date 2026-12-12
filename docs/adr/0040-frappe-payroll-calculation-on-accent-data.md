# Apply Frappe payroll rules to Accent data

**Status: accepted. No rollout.**

Accent uses Frappe HR as the reference for payroll calculation. It maps Accent's
pay agreements and time records into those rules and stores the results in
Accent Payroll Slips. Compare each component and total against Frappe for
equivalent inputs. This includes eligibility, proration, calculation order,
rounding, and India Payroll rules.

## Preserve the existing Salary Profiles table

Keep `employee_salary_profile` under its current name. This work treats the table
as read-only. Do not change its schema or insert, update, delete, or backfill its
rows.

Create a separate Salary Profiles table for the new calculation. Copy existing
agreements into it as unreviewed records. Preserve the recorded terms and leave
missing terms blank. Review the copied agreements and enter explicit pay terms
before using them. Derive payroll CTC from the applicable components. Legacy CTC
does not supply missing monthly earnings or an hourly wage.

Once the new calculation applies, a missing or unreviewed agreement blocks the
Employee's new Payroll Slip. The calculation does not fall back to a legacy
Salary Profile. Previously recorded Payroll Slips keep their stored figures.

## Use submitted Payable Hours

Hourly pay uses Payable Hours from a submitted Timesheet. A submitted zero is
valid. A missing submission blocks the Employee's draft Payroll Slip. Keep the
Timesheet Report's monthly grid and Excel format. Show the submitted Payable
Hours separately from live Logged Hours for comparison.

## Prepare statutory files for review

Use the India Payroll rules for statutory deductions and employer contributions.
Generate statutory reports and filing-ready files for operator review. Filing
submission and remittance stay outside Accent.

Use recorded Payroll Slips for prior taxable earnings and tax deducted. Require
reviewed opening figures where that history is incomplete. Block a calculation
or file when it needs an unresolved figure.

## Start after verification

Compare each result against the Frappe HR and India Payroll rules in the source
checkouts beside this repo (`../frappe-review/`). No WSL bench or Frappe instance
runs on this workstation, so no live-instance comparison is available. Verify
with Accent tests built from worked examples taken from that source.
Record the first open Payroll Run that uses the new calculation during rollout.
Keep the existing Payroll Run workflow.

This decision replaces the calculation design in
[ADR-0010](0010-hours-logged-pay-basis.md) for newly priced Payroll Slips after
activation. It takes a narrower approach than
[ADR-0039](0039-payroll-uses-agreed-pay-bases.md): it changes calculation and
inputs without adding a Payroll Run workflow or cutover panel.
[Issue #501](https://github.com/tzevk/accent/issues/501) defines the
implementation scope and test coverage.
