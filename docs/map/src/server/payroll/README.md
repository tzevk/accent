# src/server/payroll

**Scope:** Pure Frappe-style salary component evaluation for Accent data (#501). No database, route, or UI wiring yet.

## Entry points

| File                                                                                             | Responsibility                                                                                                   |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [component-calculation.ts](../../../../../src/server/payroll/component-calculation.ts)           | `calculatePayrollComponents`: fixed, formula, and hourly earning amounts with Frappe ordering and proration      |
| [component-calculation.test.ts](../../../../../src/server/payroll/component-calculation.test.ts) | Focused proof for proration, formulas, hourly evidence, rounding modes, the statutory seam, and rejections       |
| [statutory-files.ts](../../../../../src/server/payroll/statutory-files.ts)                       | Pure EPF register/ECR, ESIC register/CSV, and LWF register/CSV formatting from recorded slip evidence            |
| [statutory-files.test.ts](../../../../../src/server/payroll/statutory-files.test.ts)             | Captured ECR bytes, pinned-source ESIC/LWF CSV literals, threshold barriers, rounding, and missing-data refusals |

## Boundaries

- The caller resolves the reviewed pay agreement, payment days, total working days, rounding system setting, and submitted Payable Hours. This module never reads `employee_salary_profile`, Logged Hours, or any table.
- Sections evaluate in Frappe order: earnings, gross, deductions, employer contributions. Statistical rows feed later formulas but are never payable lines.
- Payment-day rows prorate their full-cycle amount by `paymentDays / trunc(totalWorkingDays)`, matching Frappe `cint` denominator behavior. Formulas support only arithmetic, references, `min`/`max`/`ceil`/`floor`, and simple conditions. Unsupported inputs throw named errors.
- Hourly earnings use the agreed hourly wage times submitted Payable Hours. A missing submission and a failed time read throw distinct errors; an explicit submitted zero is valid.
- The `statutory` input is the seam for the India Payroll stage: its deductions run after structure deductions and its employer contributions after structure employer contributions. No statutory rule is calculated here, and taxable-salary variable components are rejected until that stage owns them.
- Money arithmetic uses `src/lib/money.ts`. The caller passes the Frappe rounding system setting explicitly: `bankers-legacy` (Frappe default), `bankers`, or `commercial`.
- `statutory-files.ts` formats only. The caller supplies recorded slip/contribution evidence, selects submitted/in-scope slips, and applies company/date/status filters; missing identity or wage evidence blocks the ECR instead of being invented. ECR output matches the captured bytes in `scripts/payroll/reference/expected.json`. No ESIC/LWF CSV bytes were captured there, so those literals are hand-derived from the pinned India Payroll register sources and remain unverified against a WSL capture. File generation never submits or remits.

## Related context

- [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) records the accepted Frappe calculation boundary.
- Reference source is the pinned WSL Frappe HR bench (`salary_slip.py` `calculate_net_pay`, `get_amount_based_on_payment_days`, `get_component_totals`; `salary_structure_assignment.py` `calculate_ctc_and_gross`).
