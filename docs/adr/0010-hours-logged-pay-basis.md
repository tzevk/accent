# Pay is the month's CTC over its hours, paid at the hours logged

Every slip priced Gross from the Salary Profile's agreed `gross_salary`, and the
one work-truth the rest of the system has — `user_activity_assignments.daily_entries`,
the Logged Hours behind the timesheet, utilization and project-cost reports —
never reached a Payroll Slip. Attendance could only subtract through a manual
`lop_deduction` nothing computed, and the glossary called CTC display-only. A
month could therefore be signed off with pay that had no traceable relationship
to the hours anyone worked.

We decided the month's Gross is **Hourly Rate × Logged Hours**:

- **Hourly Rate** = CTC ÷ **Basis Hours**.
- **CTC** is `employee_salary_profile.employer_cost`, falling back to
  `gross_salary` then `gross` — the Monthly Cost chain the cost and utilization
  reports already read.
- **Basis Hours** = the payroll month's working days (Sundays and active
  `holiday_master` dates excluded, `getWorkingDaysForMonth`) × the profile's
  `std_hours_per_day` (default 8). It is stored on the slip.
- **Logged Hours** = the month's `daily_entries.hours` summed per employee
  (overtime counts, uncapped — GLOSSARY.md: Logged Hours). Assignment rows
  resolve by `employee_id`, else the linked user's `employee_id`, else an
  email/username match, the resolution the company-wide cost report
  established. A month with no logged rows pays 0.
- The rule is the same for every Employee Type; the slip stores its four inputs
  (`ctc_used`, `basis_hours`, `hourly_rate`, `logged_hours`) so the arithmetic
  survives a later Salary Profile or timesheet change (ADR-0009).

Attendance no longer reduces money a second time: the export salary sheet's
absence pro-rata is gone, so no reader re-prices a slip. Attendance OT no longer
earns its own premium (`ot_rate` is stored 0) because the logged hours already
carry every hour worked at the rate; `overtime_hours` remains a snapshot figure.

Considered: (a) apportion over the profile's `std_working_days` (26, the
utilization report's denominator) — rejected, the month's own working calendar
is the attendance truth the request named; (b) apportion over the hours actually
attended (`employee_attendance` in/out times) — rejected, fewer attended hours
would _raise_ the rate; (c) cap pay at attended payable hours — rejected, hours
alone decide; (d) keep the attendance OT premium on top — rejected, it double
counts hours already in the numerator; (e) apply the rule only to hourly/daily
salary types — rejected, one rule for all.

Consequences: a fully logged month pays exactly the CTC (money math uses the
unrounded rate; `hourly_rate` stores the two-decimal display rate, as the
utilization report's CTC rate does); CTC becomes a payroll input, inverting the
previous glossary rule; hourly/daily/custom profiles' direct
`hourly_rate`/`daily_rate` no longer price payroll; a month whose timesheet was
not maintained now pays 0, which Generate shows before Finalize locks it; the
utilization report's Bench Cost keeps its own 26 × 8 CTC rate — the two rates
diverge by month and are a follow-up unification, not a hidden constant (note,
2026-10-05: ADR-0003's utilization-v2 amendment closes this — the utilization
report now prices at CTC ÷ Basis Hours); the Payroll Slip document, both PDFs
and the run dashboard print CTC / Month Hours / Hours Logged / Rate; the Excel
salary sheet reports the slip's own figures.

Operator-facing walkthrough of this decision: [`docs/app/payroll/operator-guide.md`](../app/payroll/operator-guide.md).

## Amendment: explicit monthly earnings preview (#508, 2026-12-13)

> Superseded in part. [ADR-0040](0040-frappe-payroll-calculation-on-accent-data.md#amendment-october-2026-salary-sheet-rules-2026-12-18) replaces the working-day proration and two-decimal partial-month rounding below with paid calendar days ÷ days in month and whole-rupee components.

For a monthly Pay Basis agreement priced under ADR-0039/ADR-0040, this
decision's universal formula no longer prices monthly earnings. The
preview in `src/server/payroll-monthly` applies the Frappe HR payment-days
model (hrms `5853ecbd9564134305cd8ea47323f2c273f4840a`, v16.60.3,
`salary_slip.py`): payable days are the clipped employment window's working
days minus unpaid leave (`LWP`/`UL`), authored absence and the non-worked
half of a half day; paid leave is preserved; each earning component with
`depends_on_payment_days` is prorated as
`amount × payable_days / total_working_days`, where the denominator is the
full month's working days. Components are evaluated in payroll order and
rounded to two decimals (half-up, Accent Decimal money) per component; the
total is the sum of the rounded components. Worked examples with literals
independent of the code live in
`src/server/payroll-monthly/calculate.test.ts`.

Intentional departures, recorded here:

- The work calendar is the Timesheet Report calendar (company weekly offs
  plus active `holiday_master` dates), not this decision's Sundays-only
  Basis Hours denominator, because attendance evidence is authored against
  that calendar.
- A working day inside employment with no Attendance Record blocks the
  preview (`null` payable days). It is neither treated as present, as the
  legacy attendance summary assumed when no rows existed, nor as absent.
- Project Logged Hours minutes are informational only: low project time
  never reduces monthly earnings, and no second loss-of-pay deduction is
  applied to a day already counted once from its attendance status.
- Overtime minutes are reported separately and never added to monthly
  earnings here; pricing them is issue #509. A missing overtime rate
  therefore does not block this preview.
- Frappe's optional round-to-nearest-integer Salary Component flag and
  timesheet-based components are not adopted; Accent rounds every
  component to two decimals and prices no timesheet component monthly.

Historical Payroll Slips keep their stored ADR-0010 figures (ADR-0009);
this amendment prices only new monthly-basis previews and, from #510, new
drafts generated under the explicit Pay Basis rules.

## Amendment: hourly earnings preview (#509, 2026-12-13)

> Historical pricing. [ADR-0040](0040-frappe-payroll-calculation-on-accent-data.md#amendment-daily-overtime-eligibility-and-pricing-2026-12-17-client-salary-sheet) supersedes the overtime threshold, rate, and examples below.

For an hourly Pay Basis agreement priced under ADR-0039/ADR-0040, the
preview in `src/server/payroll-time/overtime.ts` (the same builder and
loader as the #507 daily overtime preview; no second formula) prices
**reviewed Payable Hours** per Timesheet day, split at the fixed 480
minutes: regular minutes earn the explicit Hourly wage and overtime
minutes earn the full explicit Overtime rate, each minute exactly once.
At ₹200 regular and ₹300 overtime, a 10-hour day shows ₹1,600 regular
and ₹600 overtime (₹2,200 combined). Days also carry decimal
`regular_hours`/`overtime_hours`, and the month carries
`payable_hours`, `regular_hours`, `overtime_hours` and the combined
`totals.total_amount` that generation (#510) reuses; amounts always
price from minutes, never from the rounded decimal hours.

- A Confirmed Zero is valid priced time at zero. Unresolved fallback or
  missing time blocks pricing: month minute, hour and amount totals stay
  `null`, with candidate regular/overtime amounts shown for review only.
- No payment-days proration and no additional absence deduction apply:
  Payable Hours are the priced time, so an authored zero day contributes
  nothing and subtracts nothing. This decision's CTC ÷ Basis Hours rate
  never prices an hourly agreement.
- Rounding: each day's amount is `minutes / 60 × rate` rounded half-up
  to paise (Decimal money); month amounts are the sums of the rounded
  day amounts, so the visible day rows always add up to the total.
  Worked examples with literals independent of the code — fractional
  hours (7.5h, 9.75h), the ₹200/₹300 10-hour day, confirmed zero, and
  the half-up boundary (1 overtime minute at ₹199.50 = ₹3.325 → ₹3.33
  per day; two such days total ₹6.66, not a once-rounded ₹6.65) — live
  in `src/server/payroll-time/overtime.test.ts`.

Pinned upstream comparison — Frappe HRMS `5853ecbd9564134305cd8ea47323f2c273f4840a`
(v16.60.3, `hrms/payroll/doctype/salary_slip/salary_slip.py`): a
timesheet-based slip prices one component as
`hour_rate × total_working_hours` (float hours; its test asserts hour
rate 50 × 2 hours = 100). Accent agrees on rate × hours for regular time,
including fractional hours, and intentionally differs on overtime:

- The fixed 480-minute daily split prices overtime minutes at a distinct
  full Overtime rate instead of the single wage rate on every hour. At
  ₹200/₹300 a 10-hour day is ₹2,200 here, not ₹2,000 at one rate.
- Overtime derives from Payable Hours per day. There is no Overtime Type
  with standard/weekend/holiday multipliers, no maximum-duration cap, and
  no separate Overtime Slip creating Additional Salary; monthly overtime
  is priced on top of day-based earnings and hourly overtime replaces
  the wage for those minutes, in the same preview.
- The Overtime rate is the explicit full rate on the Salary Profile,
  never a multiplier of the Hourly wage and never derived as
  component ÷ payment days ÷ standard hours.
- Unreviewed fallback or missing time blocks pricing until HR review;
  Accent has no submitted Timesheet to price directly.
- Rounding is per day (rows sum to the month total), not once at
  component/total currency precision.

Historical Payroll Slips keep their stored ADR-0010 figures (ADR-0009);
this amendment prices only new hourly-basis previews and, from #510, new
drafts generated under the explicit Pay Basis rules.

## Amendment: statutory pricing, tax evidence and paid corrections in new drafts (#511/#512/#515, 2026-12-13)

New drafts (#510) priced under ADR-0039/ADR-0040 now also carry:

- **Statutory amounts from recorded eligibility (#511):** PF, ESI,
  Professional Tax and Labour Welfare employee deductions and the matching
  employer contributions (PF employer split, ESI employer, EDLI, PF admin,
  gratuity provision, insurance, MLWF/LWF employer) are calculated by the
  built-in India Payroll rules pinned in `src/server/payroll-drafts/` and
  recorded on the slip; employer contributions never reduce net pay.
  Evidence is recorded on the dated Salary Profile by HR (employment state,
  date of birth/gender where a rule needs it, EPS membership, disability and
  exemption flags, PF wage election). Missing evidence blocks only that
  Employee's draft by name (`pf_wage_base_missing`, `pt_state_missing`,
  `pt_periodic_evidence_missing` for cumulative half-yearly/yearly states,
  and the like) — it is never inferred from earnings or CTC, and explicit
  manual-override amounts on the profile still win for their own field.
- **Income tax evidence (#512):** in order, an explicit profile TDS
  percentage (zero is valid evidence), a reviewed Tax Period exemption (a
  selected slab overrides it), or the pinned slab engine over resolved
  evidence — the HR opening row for the Tax Period plus recorded Payroll
  Slips in the period. With none of those decisions the draft blocks as
  `income_tax_evidence_missing`; missing or unavailable opening figures
  block as `income_tax_history_missing`. Missing tax evidence therefore
  blocks the affected draft, never prices a guessed zero deduction.
- **Paid corrections (#515):** a signed Payroll Adjustment recorded against
  a paid slip (reason, actor, later target month, idempotency key) prices
  exactly once as a separate signed line into the target month's slip at
  generation or explicit Regeneration; the original paid slip is never
  rewritten, retries replay instead of duplicating, and a target month that
  cannot receive it stays visible as unavailable rather than being dropped.

Readers of every recorded slip — dashboard, employee view, single and bulk
PDFs, Excel — show the stored figures with no repricing from CTC or current
terms, February Professional Tax included (ADR-0009, #513). Historical
Payroll Slips keep their stored ADR-0010 figures unchanged.
