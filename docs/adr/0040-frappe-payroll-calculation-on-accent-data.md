# Apply Frappe payroll rules to Accent data

**Status: accepted. No implementation or rollout.**

Accent uses Frappe HR as the reference for payroll calculation. It maps Accent's
pay agreements and time records into those rules and stores the results in
Accent Payroll Slips. Compare each component and total against Frappe for
equivalent inputs. This includes eligibility, proration, calculation order,
rounding, and India Payroll rules.

## Preserve the existing Salary Profiles table

Keep `employee_salary_profile` under its current name, with every existing row
and the writable Salary Profiles workspace. Extend the table additively with
nullable `pay_basis`, `monthly_earnings`, `hourly_wage` and `overtime_rate`
columns. Do not copy agreements into a separate table, backfill the new
columns, or require blanket re-entry: an existing agreement with no Pay Basis
stays readable as a legacy agreement whose pay terms are missing.

The dated revisions and Salary Use Protection of
[ADR-0001](0001-payroll-salary-profile-canonical.md) and
[ADR-0036](0036-effective-dated-salary-revisions.md) govern the new terms.
An unused agreement may be corrected in place; payroll-used, Previous and
Cancelled agreements stay read-only, and a genuine pay change is a new dated
Revision. Salary writes never regenerate recorded Payroll Slips.

Choose Monthly earnings or an Hourly wage independently of Salary Type, and
record the full overtime rate separately. Recorded terms are explicit only:
legacy CTC (`employer_cost`), gross amounts and stored hourly rates never
supply a missing Monthly earnings amount, Hourly wage or overtime rate.

The workspace names each missing term and its corrective action (correct the
unused agreement, or record a new Revision once payroll has used it). Once
the new calculation applies, a missing term blocks that Employee's new
Payroll Slip, not unrelated Employees. The calculation does not fall back to
a legacy Salary Profile for the new rules. Previously recorded Payroll Slips
keep their stored figures.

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
