# src/server/payroll

**Scope:** Pure Frappe-style salary component evaluation for Accent data (#501). No database, route, or UI wiring yet.

## Entry points

| File                                                                                             | Responsibility                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [component-calculation.ts](../../../../../src/server/payroll/component-calculation.ts)           | `calculatePayrollComponents`: fixed, formula, and hourly earning amounts with Frappe ordering and proration                                                                                                                             |
| [component-calculation.test.ts](../../../../../src/server/payroll/component-calculation.test.ts) | Focused proof for proration, formulas, hourly evidence, rounding modes, the statutory seam, and rejections                                                                                                                              |
| [india-income-tax.ts](../../../../../src/server/payroll/india-income-tax.ts)                     | `calculateIndiaIncomeTax` / `calculateIndiaAnnualTax`: dated-slab annual tax (relief, surcharge with marginal relief, cess) projected from reviewed openings and spread over explicit remaining periods; pinned seeded regimes included |
| [india-income-tax.test.ts](../../../../../src/server/payroll/india-income-tax.test.ts)           | Captured midyear case (tax 200720, paid 62000, 6 periods, TDS 23120), relief/surcharge thresholds, payment-days sharing, and missing-evidence blockers                                                                                  |

## Boundaries

- The caller resolves the reviewed pay agreement, payment days, total working days, rounding system setting, and submitted Payable Hours. This module never reads `employee_salary_profile`, Logged Hours, or any table.
- Sections evaluate in Frappe order: earnings, gross, deductions, employer contributions. Statistical rows feed later formulas but are never payable lines.
- Payment-day rows prorate their full-cycle amount by `paymentDays / trunc(totalWorkingDays)`, matching Frappe `cint` denominator behavior. Formulas support only arithmetic, references, `min`/`max`/`ceil`/`floor`, and simple conditions. Unsupported inputs throw named errors.
- Hourly earnings use the agreed hourly wage times submitted Payable Hours. A missing submission and a failed time read throw distinct errors; an explicit submitted zero is valid.
- The `statutory` input is the seam for the India Payroll stage: its deductions run after structure deductions and its employer contributions after structure employer contributions. No statutory rule is calculated here, and taxable-salary variable components are rejected until that stage owns them.
- Money arithmetic uses `src/lib/money.ts`. The caller passes the Frappe rounding system setting explicitly: `bankers-legacy` (Frappe default), `bankers`, or `commercial`.
- Income tax is pure and unregistered: no PF/ESI/PT/LWF code, filing reports, DB reads, or route wiring. The caller supplies the dated slab, payroll period start, reviewed opening figures (submitted-slip aggregates plus reviewed openings, de-duplicated), current and full-cycle taxable earnings, and remaining sub-periods. Missing or unavailable evidence returns `blocked` blockers instead of defaulting to zero; an explicit zero calculates. Malformed slabs, slab-row conditions (unported), and slabs effective after the period start throw. Results list `INDIA_INCOME_TAX_UNPORTED_RULES` (exemption declarations/proofs, exempted deductions, full-tax and recurring additional earnings, unclaimed benefits, additional-salary and multiple tax components, payroll-period-factor derivation, opening aggregation, and breakup/filing reports).

## Related context

- [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) records the accepted Frappe calculation boundary.
- Reference source is the pinned WSL Frappe HR bench (`salary_slip.py` `calculate_net_pay`, `get_amount_based_on_payment_days`, `get_component_totals`; `salary_structure_assignment.py` `calculate_ctc_and_gross`).
