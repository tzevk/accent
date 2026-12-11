# src/server/payroll

**Scope:** Pure Frappe-style salary component evaluation for Accent data (#501). No database, route, or UI wiring yet.

## Entry points

| File                                                                                             | Responsibility                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [component-calculation.ts](../../../../../src/server/payroll/component-calculation.ts)           | `calculatePayrollComponents`: fixed, formula, and hourly earning amounts with Frappe ordering and proration                                                                |
| [component-calculation.test.ts](../../../../../src/server/payroll/component-calculation.test.ts) | Focused proof for proration, formulas, hourly evidence, rounding modes, the statutory seam, and rejections                                                                 |
| [component-parity.test.ts](../../../../../src/server/payroll/component-parity.test.ts)           | Direct differential parity: equivalent inputs for every captured non-statutory case through the real calculator, compared with `expected.json` via `comparePayrollOutcome` |

## Boundaries

- The caller resolves the reviewed pay agreement, payment days, total working days, rounding system setting, and submitted Payable Hours. This module never reads `employee_salary_profile`, Logged Hours, or any table.
- Sections evaluate in Frappe order: earnings, gross, deductions, employer contributions. Statistical rows feed later formulas but are never payable lines.
- Payment-day rows prorate their full-cycle amount by `paymentDays / trunc(totalWorkingDays)`, matching Frappe `cint` denominator behavior. An optional `masterDependsOnPaymentDays` overwrites the row flag, mirroring `SalaryStructure.set_missing_values`. Formulas support only arithmetic, references, `min`/`max`/`ceil`/`floor`, and simple conditions with Python-style `and`/`or` short-circuit. Condition-omitted rows read as zero to later formulas. Unsupported inputs throw named errors.
- The optional `leaveWithoutPay` input seeds the `leave_without_pay` formula variable for the slip period; the full-cycle default context always seeds it at zero, as SSA evaluation does.
- Hourly earnings use the agreed hourly wage times submitted Payable Hours. A missing submission and a failed time read throw distinct errors; an explicit submitted zero is valid.
- The `statutory` input is the seam for the India Payroll stage: its deductions run after structure deductions and its employer contributions after structure employer contributions. No statutory rule is calculated here, and taxable-salary variable components are rejected until that stage owns them.
- Money arithmetic uses `src/lib/money.ts`. The caller passes the Frappe rounding system setting explicitly: `bankers-legacy` (Frappe default), `bankers`, or `commercial`.

## Related context

- [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) records the accepted Frappe calculation boundary.
- Reference source is the pinned WSL Frappe HR bench (`salary_slip.py` `calculate_net_pay`, `get_amount_based_on_payment_days`, `get_component_totals`; `salary_structure_assignment.py` `calculate_ctc_and_gross`).
