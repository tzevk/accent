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

Choose Monthly earnings or an Hourly wage independently of Salary Type.
Neither CTC nor legacy rates supply missing terms. The stored overtime rate
and multiplier are historical only.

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

## Amendment: Daily Overtime eligibility and pricing (2026-12-17, client salary sheet)

This supersedes the separate rate and minute-by-minute eligibility in ADR-0010, the 2026-12-13 daily overtime rule in this ADR, and the attendance-grid two-hour gate in ADR-0006. The client's October 2026 salary sheet is the source for the monthly formula and rounding.

For each Timesheet day, the first eight hours (480 minutes) are regular. Every minute past 480 is eligible overtime — there is no minimum daily excess, so a one-hour overtime day pays in full. Never combine days to qualify; a short day never cancels another day's excess.

- **Monthly Pay Basis:** overtime hourly rate = `2 × (Basic + DA) ÷ (days in month × 8)`. The month's overtime amount = `ROUND_HALF_UP(overtime hourly rate × overtime hours, 0)` — the whole-rupee rounding of the sheet's `OT Amount = ROUND(2 × (Basic + DA) / (Total Days × 8) × OT Hours, 0)`. Basic + DA is recorded component evidence on the Salary Profile (`basic` + `da`, falling back to the combined `basic_plus_da`); missing evidence blocks the draft by name (`overtime_basic_da_missing`) rather than being inferred from Monthly earnings. Monthly overtime is paid on top of monthly earnings.
- **Hourly Pay Basis:** regular minutes earn the explicit Hourly wage and overtime minutes earn the same explicit Hourly wage, each minute exactly once, rounded per day to paise.
- **Preview days** show per-day reference amounts; the monthly total is the sheet whole-rupee calculation so the payable amount matches the salary register.

Timesheets keep actual hours. Existing slips retain recorded amounts (ADR-0009). Regenerate affected drafts before finalizing.

## Amendment: October 2026 salary sheet rules (2026-12-18)

The client's October 2026 salary sheet is the source for the remaining
calculation rules, alongside the Daily Overtime amendment above:

- **Partial paid days.** Monthly proration uses the sheet's calendar-day
  basis: `component × paid calendar days ÷ days in month`. Every employed
  calendar day counts as paid except unpaid leave (`LWP`/`UL`), authored
  absence (`A`) and the unpaid half of `HD`; weekly offs and holidays inside
  employment remain paid. A partial month rounds each prorated component
  half-up to whole rupees; a full month keeps its recorded component amount.
- **Whole-rupee totals.** Gross/total earnings round half-up to whole
  rupees, matching the sheet's `ROUND(SUM(...), 0)`. Component columns keep
  their recorded precision.
- **Monthly overtime base.** The sheet's overtime rate uses the month's
  prorated `Basic + DA` (its `EPFWAGE`), not the full-month figure, still
  divided by `days in month × 8` and rounded to whole rupees for the month.
- **TDS.** Percentage TDS is calculated on gross less bonus. The raw
  percentage result is preserved in the calculation snapshot
  (`income_tax.tds_unrounded` with `tds_base` and `tds_rounding:
  'nearest_100'`); the applied deduction and net pay use that result rounded
  half-up to the nearest ₹100. Slip and company-sheet deduction details show
  the rounded entry beside its unrounded calculation.
- **ESIC.** When ESIC is applicable, employee ESIC is 0.75% of gross paid
  and employer ESIC is 3.25% of gross paid, both rounded half-up to whole
  rupees. The sheet charges every flagged employee, so the ₹21,000/₹25,000
  wage ceiling, disability split and stored `esic_employee`/`esic_employer`
  overrides no longer change the priced amount; the snapshot records the
  gross basis.
- **Bonus.** The stored bonus rule is unchanged. Generate exposes an explicit
  bonus opt-in with per-employee selection (`include_bonus` and
  `bonus_employee_ids`), so unselected employees receive no bonus.

These rules apply to newly generated or regenerated drafts. Recorded slips
remain immutable snapshots (ADR-0009); existing drafts must be regenerated
explicitly to pick up the new rules.

## Consolidated branch addendum (2026-12-16)

`integration/payroll` is the single branch for payroll work. Its Payroll Run
calculation remains the incremental #503 workflow above
(`src/server/payroll-drafts/`, `src/server/payroll-monthly/`,
`src/server/payroll-time/`). The separate Frappe-compatible parity engine and
tools under `src/server/payroll/` (reviewed inputs, draft line adjustment,
corrections, journals, statutory and TDS review files) are carried in the same
branch for their dedicated `/api/payroll/*` endpoints. They do not replace,
override, or gate the run calculation; canonical generated slips carry
`calculation_snapshot`, and the `frappe_snapshot`/`frappe_submitted_at`
columns belong only to that supplementary tooling.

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

## Amendment: statutory scope narrowed; delivery recorded (2026-12-13, #503)

The section "Prepare statutory files for review" above is superseded for the
delivered workflow. Accent calculates statutory deductions and employer
contributions from recorded eligibility and records them on the Payroll
Slip (#511: PF, ESI, Professional Tax, Labour Welfare; #512: income tax —
see the ADR-0010 amendment of the same date). It generates no statutory
reports or filing-ready files, and filing submission and remittance stay
outside Accent (#503 out of scope). Where the rules need evidence one
monthly draft cannot supply — half-yearly/yearly Professional Tax states,
missing employment state or wage base, missing income-tax history — the
draft blocks by name instead of guessing; an explicit zero is evidence and
prices, a missing figure never silently prices zero.

Delivery recorded at this date: explicit terms on the preserved, writable
Salary Profiles table (#504); HR time review (#505); whole-month roster
readiness (#506); monthly and hourly/Daily Overtime previews (#508/#509);
draft generation with calculation snapshot v1, stale-draft flagging and
explicit Regenerate (#510); statutory pricing (#511) and income-tax
evidence (#512); recorded-slip readers and exports with no CTC or February
repricing (#513); whole-month finalization under the existing run lock
(#514 — integration with ADR-0008's run, not a new workflow, per the closing
paragraph above); and signed Payroll Adjustments pricing once into a later
slip (#515). Historical Payroll Slips keep their ADR-0010 figures.
