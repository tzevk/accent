# src/server/payroll-monthly

**Scope:** the monthly earnings preview for an explicit monthly Pay Basis agreement (issue #508): payable days from the work calendar, attendance and leave, and prorated earning components. Decision: [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md) under ADR-0039/ADR-0040.

## Entry points

| File                                                                 | Responsibility                                                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [calculate.ts](../../../../../src/server/payroll-monthly/calculate.ts) | Pure `calculateMonthlyPreview`: employment clipping, payable-day classification, Frappe payment-days proration, Decimal rounding, blockers |
| [index.ts](../../../../../src/server/payroll-monthly/index.ts)         | `loadMonthlyPayrollPreview` loader (dated roster profile + classified payroll-time days) and `monthlyEarningComponentsOf` |
| [calculate.test.ts](../../../../../src/server/payroll-monthly/calculate.test.ts) | Worked examples with independent literals: joining/leaving clips, paid leave, LWP/half-day/absent, missing attendance, rounding, overtime separation |
| [index.test.ts](../../../../../src/server/payroll-monthly/index.test.ts) | Loader composition over mocked roster/payroll-time seams; override-head component selection |

Callers: `src/app/api/payroll/monthly-preview/route.ts` (authorized read) and the admin payroll page's `MonthlyPayrollPreview`. Draft generation (#510) consumes the same `MonthlyPayrollPreview` output.

## Rules

- Denominator is the full month's working days on the Timesheet Report calendar (weekly offs + active holidays). Numerator is payable days inside the clipped employment window: present, paid leave and the worked half of `HD` count; `LWP`/`UL`, `A` and the non-worked half of `HD` do not. Each day counts once from its authored Attendance Record.
- A working day inside employment with no Attendance Record blocks the preview (`payable_days: null`); it is never assumed present or absent. Legacy, hourly, conflicting or component-mismatched agreements block with named corrective actions. Blocked previews price nothing (`prorated_amount: null`).
- Components with `depends_on_payment_days` prorate as `amount × payable_days / total_working_days`, rounded to two decimals (half-up) per component; the total sums the rounded components. Other components keep their full amount.
- Project minutes and overtime minutes are informational only in this preview: low Logged Hours never reduce monthly earnings, and overtime is reported separately for #509 (a missing overtime rate does not block the monthly preview). Draft generation (#510) prices overtime on top of monthly earnings and requires the Overtime rate when overtime minutes exist.

## Boundaries and traps

- Components come from the dated profile only: manual-override heads (`basic`, `da`, `hra`, `conveyance`, `call_allowance`, `other_allowances`) in override mode, else the single agreed Monthly earnings amount. Their total must equal the agreed Monthly earnings or the preview blocks. Bonus/incentive are not recurring monthly earnings and stay out.
- The loader resolves the covering profile through `loadPayrollRunRoster` at the month anchor and days through `loadPayrollTime`; an ambiguous agreement is named, never picked.
- This preview writes nothing and never re-prices a recorded Payroll Slip (ADR-0009/ADR-0010 historical formula).

## Related context

- [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md), [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md); [payroll-time guide](../payroll-time/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Payable Days, Monthly earnings, Pay Basis.
