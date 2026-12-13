# Apply Frappe payroll rules to Accent data

**Status: accepted. Implemented incrementally under #503; no production rollout yet.**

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

## Confirm payroll time in Accent — no employee submission

Payroll time is confirmed by HR inside Accent; employees do not submit
Timesheets for payroll. This replaces the submitted-Timesheet design this
section previously stated (Payable Hours from a submitted Timesheet) and
narrows the Payable OT gate for newly priced slips.

Time comes from the Timesheet Report's own days for one employee/month
(`src/server/payroll-time/`): the attendance matrix plus Effective Daily
Entries project minutes, split at IST midnight, with the employment window
applied. Each day is classified by source:

- **Project Logged Hours** minutes are accepted directly.
- **Attendance fallback** minutes are candidates only: the Timesheet Report's
  attendance mode (a month with no project time prices from status hours —
  present = standard day, half day = half standard day, plus the attendance
  overtime column), and, inside a project month, a present mark with no
  logged project time. HR confirms the fallback minutes, or a genuine zero,
  before affected work is priced.
- **Missing or unavailable** time (no project time and no usable attendance
  record on a working day) is `null`, never zero. HR may record a
  **Confirmed Zero** with the underlying inputs kept as evidence; the day
  then prices at zero instead of blocking.
- Calendar non-working days and days outside employment carry zero worked
  minutes with evidence and need no review. An authored absent/leave status
  is evidence-backed zero worked minutes.

Every confirmation records who confirmed it, when, the outcome, the minutes
accepted, an optional note, and a fingerprint of the underlying inputs
(attendance status, leave fraction, overtime column, weekly-off/holiday
flags and names, project entries, employment window, standard day). Changed
inputs invalidate the confirmation: the day becomes stale, needs review
again, and blocks pricing until re-confirmed. Payroll totals are unavailable
while any day is blocked — a partial sum is never priced as the month.

Accepted minutes split per day at the standard day: every minute beyond it
is overtime, with no two-hour threshold and no netting across days. This is
the Timesheet Report's worked-hours overtime; the attendance grid's Payable
OT gate (ADR-0006) remains a display rule there only. The employee
self-service timesheet stays a view of recorded time; it gains no submission
workflow, and review actions require payroll permissions.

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
