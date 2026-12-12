# Frappe payroll comparison for #501

Use `cases.json` to run equivalent synthetic inputs through both calculators.
This harness has no Accent database or application runtime dependency.
`expected.json` is the captured upstream output for those cases. The Accent
slice compares its candidate outcome against `expected.json` outcomes.

## Reproduce the reference

From the Accent worktree, in WSL Ubuntu:

```sh
bash scripts/payroll/reference/capture.sh /home/accent/hr-bench > capture.local.json
```

The wrapper uses the bench Python environment and archives the pinned source
from Git. It creates a fresh bench directory, database and Redis instance.
It does not read existing sites or site configuration. Both services use
private sockets. A network namespace blocks outgoing requests. The wrapper
stops both processes and removes the runtime on exit. Keep raw reruns outside
version control (`capture.local.json` is gitignored in this folder).

A bare `new-site` lacks setup-wizard fixtures, so the disposable runtime
seeds only what company and regional setup read: the `Transit` Warehouse
Type, a submitted company Holiday List Assignment, and an assets registry
naming the HRMS profile island. None of these enter payroll calculation.
HRMS then resolves holidays only through submitted assignments, not the
Company default holiday list.

Compare a rerun against `expected.json` field by field. The tests anchor
hand-derived totals, so a rerun that drifts fails instead of blessing the
new output.

| App           | Source revision                            |
| ------------- | ------------------------------------------ |
| Frappe        | `8b19f8c8e334b48e14ecee7231a1a98774c2ebd5` |
| ERPNext       | `d770a3a62e21113b61c0c9fb932ad5ee236b74ef` |
| HRMS          | `1b2d7e034e0de8e30a9e513541d7741710587ad5` |
| India Payroll | `a9918501260e01e35138ae2d9af873b136ddc62e` |

## Comparison contract

Pass an upstream outcome and the equivalent Accent outcome to
`comparePayrollOutcome` in `comparison.ts`. Compare earnings in structure
order and deductions and employer contributions by component name, plus day
and hour counts, gross, deductions, net, rounded net and annual
assignment CTC. Map names to the stable fixture component names. Keep absent
rows distinct from zero rows. Pass decimal strings; only insignificant trailing
zeros and signed zero are normalized. The ECR filename, row count and raw text
are compared exactly. For later slices, the expected argument is
`expected.json` `outcomes[<case id>]`.

`annualAssignmentCtc` comes from the Salary Structure Assignment. It differs in
meaning from actual employer cost for a partially paid month. The assignment
does not have actual submitted hours. Use the captured earning and employer
contribution rows as the evidence for actual-period cost calculations. The
assignment evaluates a full cycle seeded from its `from_date` month (payment
days equal working days, leave without pay zero), so its CTC uses that month's
statutory ceilings and conditions. The September and October 2026 statutory
cases both carry the April 2026 employer cost (₹1,950 per month), not their
slip-month employer rows. The partial case's conditional attendance bonus is
inside annual CTC but absent from the slip, where leave without pay fails it.

All Employees have a synthetic name, male gender and no Project records.
Assignments start at joining unless the case specifies an assignment date.
Monthly `base` feeds `Reference Basic Pay` (`RFB`); the tax case uses
`Reference Taxable Earnings` (`RFT`). Both base rows depend on payment days.
The partial case tests an unprorated fixed row, a prorated row, a condition that
checks leave without pay, and a formula deduction that uses the earlier
prorated base row. Structure-row proration flags are set equal to the master
flags: pinned `SalaryStructure.set_missing_values` overwrites the row flag
from the Salary Component master, so a conflicting structure flag does not
survive. The statutory cases enable EPF, ESIC and PT. Other cases disable
those switches. Amounts in `cases.json` are decimal strings; `capture.py`
passes them to Frappe at its currency precision of 2.

### Source-derived boundaries

- Pinned HRMS [`Salary Slip`](https://github.com/frappe/hrms/blob/1b2d7e034e0de8e30a9e513541d7741710587ad5/hrms/payroll/doctype/salary_slip/salary_slip.py)
  gets payment days from calendar and leave, then limits the period by joining
  and relieving dates. Proration is master-driven end to end:
  `SalaryStructure.set_missing_values` overwrites each structure row's
  `depends_on_payment_days` from the Salary Component master, the assignment's
  `get_evaluated_components` copies that flag onto resolved rows, and the slip's
  `get_amount_based_on_payment_days` prorates `default_amount` by
  payment days over working days when the slip row flag is set. A formula row
  that references a prorated component must itself be master-non-prorated or
  structure validation rejects it. The assignment seeds its full-cycle context
  from the `from_date` month with no leave without pay (see
  [`Salary Structure Assignment`](https://github.com/frappe/hrms/blob/1b2d7e034e0de8e30a9e513541d7741710587ad5/hrms/payroll/doctype/salary_structure_assignment/salary_structure_assignment.py)).
  `add_tax_components` also auto-adds master variable-tax components to a new
  slip whose structure has none, so the reference tax component master is
  created only with the tax case.
- ERPNext [`Timesheet.validate_mandatory_fields`](https://github.com/frappe/erpnext/blob/d770a3a62e21113b61c0c9fb932ad5ee236b74ef/erpnext/projects/doctype/timesheet/timesheet.py#L187)
  rejects zero hours on a time row. For `hourly-zero`, Frappe prices zero with
  no eligible Timesheet row. Accent must independently require an actual
  submitted zero; `hourly-missing` is an Accent-only blocker.
- `Salary Slip.get_opening_for` adds assignment opening amounts alongside
  submitted slips. Align the dates and avoid counting the same money twice.
  The midyear case supplies explicit opening amounts and no earlier slips.
  Accent's blocker for unresolved figures is an Accent requirement.

## Captured outcomes

All rows are from `expected.json` (provenance `captured-frappe`). Amounts are
INR decimal strings. `comparison.test.ts` anchors the partial, hourly,
September EPF, October PT and midyear tax rows with hand-derived values.

| Case                                    | Working / payment days | Gross    | Deductions                   | Employer rows | Rounded net | Notes                                                                                       |
| --------------------------------------- | ---------------------- | -------- | ---------------------------- | ------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `monthly-no-project-hours`              | 26 / 26                | 26000.0  | none                         | none          | 26000.0     | Full base with zero Project hours.                                                          |
| `partial-with-fixed-prorated-and-lwp`   | 26 / 14, LWP 1         | 15638.89 | Gross Dependency 350.0       | none          | 15289.0     | Base 14000.0, fixed 1100.25 unprorated, prorated 538.64, bonus row absent.                  |
| `hourly-zero`                           | 26 / 26, hours 0.0     | 0.0      | none                         | none          | 0.0         | Zero-hour earning row present. Accent still requires a submitted zero (`hourly-missing`).   |
| `hourly-nonzero`                        | 26 / 26, hours 7.5     | 925.88   | none                         | none          | 926.0       | 123.45 × 7.5 = 925.875, commercial rounding.                                                |
| `statutory-esi-at-ceiling`              | 31 / 31                | 21000.0  | ESI 157.5, PF 1800.0         | 2632.5 total  | 19043.0     | EPF capped at old ₹15,000 ceiling; EPS wage 0. ECR August file captured.                    |
| `statutory-esi-above-ceiling`           | 26 / 26                | 21001.0  | PF 2136.0                    | 2314.0 total  | 18865.0     | No ESI above ₹21,000. September EPF cap day-weighted to 17800, EPS wage 9800. ECR captured. |
| `statutory-epf-revised-pt-at-threshold` | 31 / 31                | 25000.0  | PF 3000.0, PT 200.0          | 3250.0 total  | 21800.0     | Revised ₹25,000 ceiling in full; Karnataka PT starts above ₹24,999. ECR captured.           |
| `midyear-tax-reviewed-opening`          | 31 / 31                | 180000.0 | Reference Income Tax 23120.0 | none          | 156880.0    | Projected tax 200720 less opening 62000, over 6 remaining periods.                          |

Earnings rows keep structure order. Deduction and employer-contribution rows
are canonicalized by component name in `expected.json` and in
`comparePayrollOutcome`: two fresh-site reruns differed only in the order of
the regionally injected PF, ESI and PT rows, with identical amounts, because
the India Payroll hooks remove and re-append those rows. Working days in
these cases exclude only listed holidays: no weekly-off configuration is
assigned, so the later slice still needs a weekly-off case.

## Accent component parity

`src/server/payroll/component-parity.test.ts` translates each captured
non-statutory case (full monthly, partial with LWP, hourly zero and
non-zero) into equivalent `calculatePayrollComponents` input the way
`capture.py` constructs it: component abbreviations, master proration flags
overwriting structure flags, currency precision 2, and Commercial Rounding.
Working days, payment days and leave without pay are derived from the case
dates and `settings.holidayDates`, not from `expected.json`.
`annualAssignmentCtc` is derived in the adapter by a full-cycle second call
(assignment month, payment days equal working days, LWP 0) times 12 for the
Monthly frequency; hourly cases project 0 because the timesheet-based
structure has no assignment earnings rows and a falsy assignment base zeroes
the CTC. The `hourly-missing` case asserts the Accent blocker throws.
To match the pinned source the calculator gained the `leave_without_pay`
input variable, the master proration-flag override, Python-style `and`/`or`
short-circuit in conditions, and zero context for condition-omitted rows.

Remaining parity gaps, not captured by these cases and not fixed here:

- The three statutory cases and `midyear-tax-reviewed-opening` are excluded
  by name in the parity test until the statutory and tax stages land.
- Component precision timing. Frappe rounds slip rows only in
  `set_precision_for_component_amounts`, after gross is totalled, and
  `calculate_net_pay` runs twice on creation (`process_salary_structure`,
  then `validate`): the timesheet row is skipped on the second pass and
  stays rounded (captured hourly gross 925.88), while fixed rows are
  re-evaluated from the structure amount. No captured case has a fixed
  amount beyond currency precision or a formula downstream of hourly wages,
  so Accent keeps its precision-rounded context and gross. A new capture
  must distinguish this before any change; expected values must never be
  adjusted to fit Accent.
- Assignment evaluation context. Frappe SSA seeds `payment_days` and
  `total_working_days` to the calendar days of the `from_date` month and
  carries assignment and employee fields (`base`, `absent_days`, and so on).
  Accent seeds its default context with working days and `leave_without_pay`
  0 only, and the adapter maps the `base` formula to a fixed assignment
  amount. Formulas reading those variables directly are not captured.
- Forward references. Frappe seeds every registered abbreviation at 0, so a
  formula may read a later component as 0. Accent throws an unknown-reference
  error unless the component was already processed or condition-omitted.
- Weekly-off calendars remain unmodelled, as noted above; the adapter days
  derivation mirrors the captured holiday-only rule. Real calendar mapping
  belongs to the input adapter.

## Statutory workflow and file handoff

The following paths are relative to the pinned India Payroll checkout. Start
with [`india_payroll/hooks.py`](https://github.com/frappe/india-payroll/blob/a9918501260e01e35138ae2d9af873b136ddc62e/india_payroll/hooks.py#L278).
The regional override runs inside HRMS `SalarySlip.calculate_net_pay` before
final totals. `company_settings.py` gates each statute; `salary_slip.py` calls
PT, ESI, LWF and EPF. `employer_contributions.py` writes separate employer rows
and supplies full-cycle contributions to assignment CTC.

| Workflow         | Pinned source and output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EPF and VPF      | `india_payroll/india_payroll/epf.py` matches wage heads by name. It applies the old ₹15,000 and revised ₹25,000 ceilings around 2026-09-17. `report/employee_provident_fund_register/employee_provident_fund_register.py:get_ecr_file` uses submitted slips and requires UANs. It emits eleven fields separated by `#~#`, without a header. The fields are UAN, member name, gross wages, EPF wages, EPS wages, EDLI wages, employee EPF plus VPF, EPS, employer EPF difference, non-contributory days and refund. Captured: August caps EPF wages at 15000 with EPS wages 0 before the revision; September caps per ceiling and day-weights, giving EPF wages 17800 and EPS wages 9800 on a 21001 wage; October uses the full revised 25000. |
| ESIC             | `india_payroll/india_payroll/esi.py` checks full-cycle covered wages against ₹21,000 or ₹25,000 for disability, then uses paid wages for contributions. `report/esic_register/esic_register.py` supplies report rows. Its paired JS exports employee, IP number, gross wages, both shares, total and coverage status as CSV.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Professional Tax | `india_payroll/india_payroll/professional_tax.py` chooses the state and effective schedule. Periodic states read prior submitted slips. Pinned Karnataka slabs are 0 up to ₹24,999 and ₹200 above (₹300 in February); captured at ₹25,000 in October. The pinned README mentions a PT Register, but the repository contains no corresponding report or exporter.                                                                                                                                                                                                                                                                                                                                                                              |
| LWF              | `india_payroll/india_payroll/lwf.py` applies state, month and exemptions. `report/lwf_register/lwf_register.py` supplies report rows; its JS exports state, frequency, both shares, total and status, plus employee, department and designation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Income tax       | `india_payroll/install.py` seeds the slabs, and `india_payroll/india_payroll/income_tax_utils.py` provides the India surcharge and marginal relief override. HRMS exports Income Tax Computation and Income Tax Deductions reports. Captured midyear case: opening taxable 960000 plus current and future structured earnings, less the 75000 standard exemption, gives projected tax 200720 with cess; less opening tax deducted 62000, over 6 remaining periods, is 23120 for October.                                                                                                                                                                                                                                                      |
| TDS returns      | `india_payroll/india_payroll/tds/data_assembly.py` reads submitted slips. `tds/sheet_json.py:build_sheet_json` assembles 24Q or Form 138 workbook payloads. `tds/filing.py` validates deductor, PAN, challan and reconciliation evidence. Sandbox returns the TXT, the FVU ZIP and Form 27A. The pinned app obtains those files remotely; the local workbook payload is a separate comparison surface.                                                                                                                                                                                                                                                                                                                                        |
| Form 16          | `india_payroll/india_payroll/doctype/form_16/form_16.py` calls `tds/form16.py` to request Part A and generate Part B. These use the external workflow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Filing, remittance and remote service calls are outside this reference run.
The ESIC and LWF CSVs, the TDS workbook, and external artefacts are separate
verification work for the statutory slice. LWF is identified from source
only: `enableLwf` is false in these settings, so no LWF amount is captured.
Weekly-off calendars are likewise unmodelled; working days here exclude
only the listed holidays. The Accent-only `hourly-missing` blocker has no
upstream outcome by design.
