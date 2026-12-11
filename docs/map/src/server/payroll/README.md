# src/server/payroll

**Scope:** Pure Frappe-style salary component evaluation and India Payroll statutory contributions for Accent data (#501). No database, route, or UI wiring yet.

## Entry points

| File                                                                                                             | Responsibility                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [component-calculation.ts](../../../../../src/server/payroll/component-calculation.ts)                           | `calculatePayrollComponents`: fixed, formula, and hourly earning amounts with Frappe ordering and proration                                                                                       |
| [component-calculation.test.ts](../../../../../src/server/payroll/component-calculation.test.ts)                 | Focused proof for proration, formulas, hourly evidence, rounding modes, the statutory seam, and rejections                                                                                        |
| [india-statutory-contributions.ts](../../../../../src/server/payroll/india-statutory-contributions.ts)           | `calculateIndiaPayrollContributions` and bench-equivalent helpers: EPF/VPF and employer allocation, ESI, state professional tax, and Labour Welfare Fund                                          |
| [india-statutory-contributions.test.ts](../../../../../src/server/payroll/india-statutory-contributions.test.ts) | Pinned-bench boundary proof: ceiling revision and service weighting, EPS slices, ESI coverage split, PT slabs/revisions/periodic periods, LWF frequencies, employer registry, and rejection cases |

## India Payroll contributions

- The caller resolves Payroll Settings toggles, multi-company scope, effective assignment values (EPF applicability, actual-wage election, VPF election, disability flag, employment state, gender, LWF exemption), joining/relieving dates, evaluated earning rows, gross pay, and periodic prior-period aggregates. This module never reads a table or a Frappe service.
- PF and ESI wages count only Basic/Dearness Allowance/Retaining Allowance earnings by component name, excluding Additional Salary rows. ESI also excludes statistical and total-excluded rows and judges coverage on the full-cycle wage while levying on the paid wage. PF follows the bench day-weighted ceilings across the 2026-09-17 revision, with joining/leaving service weighting and per-ceiling EPS eligibility.
- Professional tax follows the bench state slabs, month amounts, Odisha repeal and West Bengal revisions, the Maharashtra women exemption, and incremental half-yearly/yearly deduction from submitted-slip aggregates the caller supplies. Labour Welfare Fund follows bench state frequencies; its employer share is register evidence only, never a slip employer line.
- A missing wage earning, a missing or unsupported professional-tax state, missing Maharashtra gender evidence, missing periodic prior figures, unresolved multi-company scope, and an Amount-mode VPF election without payment-day evidence throw named errors. The bench warns or silently deducts zero in several of these cases; the module header records each divergence.
- Legacy helpers in `src/utils/payroll-config.js` and `src/utils/payroll-calculation.js` are not reused: their gross-pay wage bases, fixed 15000 ceiling, Maharashtra-only slabs, and schedule-driven MLWF amounts do not match the bench comparisons. The February flat-300 rule in `src/lib/payroll.js` stays a stored-slip reader correction.

## Boundaries

- The caller resolves the reviewed pay agreement, payment days, total working days, rounding system setting, and submitted Payable Hours. This module never reads `employee_salary_profile`, Logged Hours, or any table.
- Sections evaluate in Frappe order: earnings, gross, deductions, employer contributions. Statistical rows feed later formulas but are never payable lines.
- Payment-day rows prorate their full-cycle amount by `paymentDays / trunc(totalWorkingDays)`, matching Frappe `cint` denominator behavior. Formulas support only arithmetic, references, `min`/`max`/`ceil`/`floor`, and simple conditions. Unsupported inputs throw named errors.
- Hourly earnings use the agreed hourly wage times submitted Payable Hours. A missing submission and a failed time read throw distinct errors; an explicit submitted zero is valid.
- The `statutory` input is the seam for the India Payroll stage: its deductions run after structure deductions and its employer contributions after structure employer contributions. No statutory rule is calculated in `component-calculation.ts`, and taxable-salary variable components are rejected until that stage owns them. `india-statutory-contributions.ts` is that stage's pure calculator; wiring it into the seam is a later slice.
- Money arithmetic uses `src/lib/money.ts`. The caller passes the Frappe rounding system setting explicitly: `bankers-legacy` (Frappe default), `bankers`, or `commercial`.

## Related context

- [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) records the accepted Frappe calculation boundary.
- Reference source is the pinned WSL Frappe HR bench (`salary_slip.py` `calculate_net_pay`, `get_amount_based_on_payment_days`, `get_component_totals`; `salary_structure_assignment.py` `calculate_ctc_and_gross`). India Payroll contributions additionally port the pinned `india_payroll` app (`epf.py`, `esi.py`, `professional_tax.py`, `lwf.py`, `employer_contributions.py`); revision pins are recorded in the module header.
