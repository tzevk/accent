# src/server/payroll-monthly

**Scope:** the monthly earnings preview for an explicit monthly Pay Basis agreement (issue #508): payable days from the work calendar, attendance and leave, and prorated earning components. Office Contract monthly pay (#518) is the exception: calendar-coverage proration instead of payable days (below). Decision: [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md) under ADR-0039/ADR-0040.

## Entry points

| File                                                                             | Responsibility                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [calculate.ts](../../../../../src/server/payroll-monthly/calculate.ts)           | Pure `calculateMonthlyPreview`: employment clipping, payable-day classification, Frappe payment-days proration, Decimal rounding, blockers                                              |
| [index.ts](../../../../../src/server/payroll-monthly/index.ts)                   | `loadMonthlyPayrollPreview` loader (dated roster profile + classified payroll-time days), `monthlyEarningComponentsOf`, and the #518 office Contract calendar-coverage selection add-on |
| [calculate.test.ts](../../../../../src/server/payroll-monthly/calculate.test.ts) | Worked examples with independent literals: joining/leaving clips, paid leave, LWP/half-day/absent, missing attendance, rounding, overtime separation                                    |
| [index.test.ts](../../../../../src/server/payroll-monthly/index.test.ts)         | Loader composition over mocked roster/payroll-time seams; override-head component selection                                                                                             |

Callers: `src/app/api/payroll/monthly-preview/route.ts` (authorized read) and the admin payroll page's `MonthlyPayrollPreview`. Draft generation (#510) consumes the same `MonthlyPayrollPreview` output.

## Rules

- Salary-sheet calendar rule: denominator is the month's total calendar days. Numerator `calendar_payable_days` is every employed calendar day except unpaid leave (`LWP`/`UL`), authored absence (`A`) and the unpaid half of `HD`; working-day present, paid leave and the worked half of `HD` count from their Attendance Record. Weekly offs and holidays inside employment remain paid. The working-day fields (`total_working_days`, `payable_days`) remain on the payload for attendance display.
- A working day inside employment with no Attendance Record blocks the preview (`payable_days: null`, `calendar_payable_days: null`); it is never assumed present or absent. Legacy, hourly, conflicting or component-mismatched agreements block with named corrective actions. Blocked previews price nothing (`prorated_amount: null`).
- Components with `depends_on_payment_days` prorate as `amount × calendar_payable_days / days_in_month`; a partial month rounds each component half-up to whole rupees and a full month keeps its recorded component amount (two decimals). The total sums the rounded components. Other components keep their full amount.
- **Office Contract monthly (#518):** a `contract` Salary Type on the monthly Pay Basis (roster Salary Type wins, profile `salary_type` is the fallback) never prices from payable days. The loader reuses the canonical pure calendar calculation from `@/server/payroll-drafts/calculate` (`isOfficeContractPay` + `applyOfficeCalendarPreview`, the same helper draft generation prices from): each component prorates as `full_amount × covered_days / days_in_month`, where covered days are the inclusive calendar days in the intersection of the month, the employment window and the agreement effective window (null bounds are open-ended), rounded per component as above. Classified time is not loaded at all for this basis (mirroring the draft loader, an empty day list prices coverage), so an unavailable time source can neither fail nor block it, and its attendance-derived fields carry no evidence. The attendance/calendar blockers `missing_attendance`, `invalid_attendance_status`, `incomplete_work_calendar`, `duplicate_calendar_day` and `calendar_no_working_days` neither block nor reduce it; `agreement_dates_invalid`, `outside_agreement_month` and the ordinary employment/terms/component blockers still block, and a blocked preview prices nothing (`prorated_amount`/`monthly_earnings_prorated` null). Hourly Contract stays hourly (`pay_basis_not_monthly` in this preview); ordinary monthly is unchanged.
- Project minutes and overtime minutes are informational only in this preview: low Logged Hours never reduce monthly earnings, and overtime is reported separately for #509. Draft generation (#510) prices overtime on top of monthly earnings using the month's prorated `Basic + DA` (`proratedBasicPlusDaForOvertime`) at `2 × (prorated Basic + DA) ÷ (days in month × 8)` per overtime hour, rounded half-up to whole rupees for the month; missing Basic + DA blocks `overtime_basic_da_missing`.

## Boundaries and traps

- Components come from the dated profile only: manual-override heads (`basic`, `da`, `hra`, `conveyance`, `call_allowance`, `other_allowances`) in override mode, else the single agreed Monthly earnings amount. Their total must equal the agreed Monthly earnings or the preview blocks. Bonus/incentive are not recurring monthly earnings and stay out.
- The loader resolves the covering profile through `loadPayrollRunRoster` at the month anchor and days through `loadPayrollTime`; an ambiguous agreement is named, never picked.
- This preview writes nothing and never re-prices a recorded Payroll Slip (ADR-0009/ADR-0010 historical formula).

## Payload contract: coverage (#518)

`loadMonthlyPayrollPreview` returns `MonthlyPayrollPreviewWithCoverage` — the `calculate.ts` shape plus one additive field:

- `coverage: null` on every ordinary monthly and hourly preview.
- On office Contract monthly only: `coverage: { basis: 'calendar_days', covered_days, days_in_month, cover_start, cover_end }`, with `cover_start`/`cover_end` the inclusive covered window (`null` when `covered_days` is 0).

Consumers must branch on the explicit path `preview.coverage.basis === 'calendar_days'` and, only then, explain amounts as `full amount × covered_days ÷ days_in_month`. When coverage is present they must not reuse the ordinary `calendar_payable_days ÷ days_in_month` explanation or the attendance tiles: `payable_days` there remains the canonical helper's value (covered calendar days) and is not presented as attendance payable days. Ordinary monthly previews expose `days_in_month` and `calendar_payable_days` and are explained as `full amount × calendar_payable_days paid days ÷ days_in_month days in month`; the Attendance & Salary Calculation UI (`src/components/payroll/MonthlyPayrollPreview.tsx`) implements both branches.

## Related context

- [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md), [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md); [payroll-time guide](../payroll-time/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Paid Calendar Days, Monthly earnings, Pay Basis.
