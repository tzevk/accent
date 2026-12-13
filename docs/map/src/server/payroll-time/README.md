# src/server/payroll-time

**Scope:** the reusable payroll-time loader and HR confirmation store: one employee/month of day minutes classified by source, with evidence and blockers. Decision: [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) (time portion).

## Entry points

| File                                                                        | Responsibility                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [index.ts](../../../../../src/server/payroll-time/index.ts)                 | `loadPayrollTime`, `confirmPayrollTime`, `clearPayrollTime`, `loadOvertimePreview`; composes Timesheet Report inputs, employment window, confirmations, and the covering agreement's explicit pay terms                                                                   |
| [classify.ts](../../../../../src/server/payroll-time/classify.ts)           | Pure day classification: sources, candidates, blockers, regular/overtime split, input fingerprints                                                                                                                                                                        |
| [overtime.ts](../../../../../src/server/payroll-time/overtime.ts)           | Pure overtime/hourly earnings preview builder: fixed 480-minute daily split for both Pay Bases, per-day regular/overtime amounts at explicit rates, decimal hours, combined hourly totals for generation (#510), named blockers                                           |
| [reviews.ts](../../../../../src/server/payroll-time/reviews.ts)             | `payroll_time_reviews` reads/upserts/deletes; confirmation target selection                                                                                                                                                                                               |
| [db-schema.ts](../../../../../src/server/payroll-time/db-schema.ts)         | Partial Drizzle mapping of `payroll_time_reviews` (forward migrations author the database)                                                                                                                                                                                |
| [classify.test.ts](../../../../../src/server/payroll-time/classify.test.ts) | Day-source, blocker, stale-confirmation, and overtime-split rules                                                                                                                                                                                                         |
| [index.test.ts](../../../../../src/server/payroll-time/index.test.ts)       | Loader composition: project evidence aggregation, employment window, invalid-date blocker                                                                                                                                                                                 |
| [reviews.test.ts](../../../../../src/server/payroll-time/reviews.test.ts)   | Confirmation target selection: bulk scope, dated zero on fallback, refusal codes                                                                                                                                                                                          |
| [overtime.test.ts](../../../../../src/server/payroll-time/overtime.test.ts) | Fixed-480 split at 8h/8h01/10h/11h, split projects, no monthly netting, missing-rate and fallback blockers; #509 hourly ₹1,600/₹600 at ₹200/₹300, fractional hours, pinned Frappe rate×hours examples, half-up per-day rounding, confirmed zero, unresolved-time blocking |

Callers: `src/app/api/payroll/time-review/route.ts` (HR review API), `src/app/api/payroll/overtime-preview/route.ts` (daily overtime preview), and the Timesheet Report panel. Payroll generation siblings consume `totals.payable_minutes` from this loader.

## Overtime preview

`loadOvertimePreview` (#507, extended by #509) reuses `loadPayrollTime` for the classified month, resolves the explicit Pay Basis terms of the one Salary Profile covering the month (`loadSalaryProfileResolution`; missing/ambiguous agreements become named blockers, never CTC-derived rates), and builds the preview with `buildOvertimePreview`. The preview split is fixed at 480 minutes for both Pay Bases regardless of the profile standard day, and the classifier splits at the same fixed 480 so review, preview and pricing agree. Every minute past 480 earns the full Overtime rate; there is no two-hour gate and no monthly netting. Unreviewed fallback/missing days keep minute, hour and amount totals `null` (candidate regular/overtime split and amounts shown for review); a confirmed zero prices at zero. Day amounts are `minutes/60 × rate` rounded half-up to paise; month amounts sum the rounded day amounts. For hourly agreements each day also carries `total_amount` (regular + overtime) and decimal `regular_hours`/`overtime_hours`, and month totals carry `payable_hours`/`regular_hours`/`overtime_hours` plus the combined `total_amount` generation (#510) reuses — no proration and no second absence deduction ever apply. Monthly agreements leave `total_amount` null and keep overtime separate.

## Day classification

Inputs are the Timesheet Report payload (`fetchTimesheetData`: `buildDays` attendance matrix + Effective Daily Entries project rows) — review and the printed timesheet share one source by construction. Project hours become whole minutes per project (rounded), summed per day with per-project evidence.

| Source                | Minutes   | Review needed                                            |
| --------------------- | --------- | -------------------------------------------------------- |
| `project`             | logged    | no                                                       |
| `attendance_fallback` | candidate | yes — confirm fallback or zero                           |
| `missing`             | `null`    | yes — confirm zero (or fallback when a candidate exists) |
| `confirmed_zero`      | 0         | no (valid confirmation)                                  |
| `attendance_zero`     | 0         | no — authored absent/leave status is the evidence        |
| `non_working`         | 0         | no — weekly off/holiday without a present mark           |
| `outside_employment`  | 0         | no                                                       |

Month mode follows the Timesheet Report: any project minutes in the month make it a project month, where a present mark without logged time is `missing` (candidate kept for a possible fallback confirmation). With no project time at all, present/half-day statuses supply fallback candidates (status hours + attendance overtime column).

Regular/overtime split is per day at the fixed payroll split of 480 minutes (the configurable Timesheet standard day applies only to fallback candidate generation, never to classification): every minute past eight hours is overtime, no netting across days. Month totals (`payable_minutes`, regular, overtime) are `null` while any blocker exists; `known_minutes` sums resolved days for display only.

## Confirmations and invalidation

`payroll_time_reviews` holds one current row per employee/month/day (unique key): outcome (`fallback`/`zero`), accepted minutes, confirmer, timestamp, optional note, and an SHA-256 fingerprint of the day inputs (attendance status/leave/overtime, weekly-off/holiday flags and names, day type, status hours, project minutes and evidence, employment inclusion, standard day). The classifier recomputes the fingerprint on every load: a mismatch reports the confirmation `stale`, restores the blocker, and requires re-confirmation. Changed inputs therefore invalidate review instead of being silently repriced.

Writes: `confirmPayrollTime` reclassifies, selects eligible days (all, or one `date`), and upserts inside the caller's transaction (the route's `withTransaction`). Bulk zero applies only to missing days — zeroing a fallback day is a deliberate per-day decision, never bulk. `clearPayrollTime` deletes one day's row (HR undo). There is no employee submission path: confirmations require `payroll:update` at the route.

## Boundaries and traps

- The loader's Timesheet inputs always come from `fetchTimesheetData`'s pool reads, even when the caller passes a transaction executor; the executor covers the employment and confirmation reads/writes. Inside a caller transaction, confirmation reads see the transaction's own writes, while timesheet inputs read committed state.
- Employment window resolution reuses `resolveEmploymentDates` from `payroll-run-roster` (`joining_date` wins, `hire_date` fallback, `exit_date` closes). Present-but-invalid dates add a month-level `employment_dates_invalid` blocker; an unknown start/end stays open-ended rather than invented.
- A confirmation whose fingerprint matches but whose outcome no longer fits the day is reported stale, never priced.
- Project minutes are rounded per project per day (Work Period slices carry sub-minute precision in the report; payroll prices whole minutes).
- Confirming workers are Users (`confirmed_by` → `users.id`); the review table cascades on hard delete of either FK because priced history lives on Payroll Slips, not review rows (migration `20261213051553_payroll_time_reviews`).

## Related context

- [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) time portion; [ADR-0006](../../../../../docs/adr/0006-payable-ot-gate-coexists-with-timesheet.md) for the attendance-grid gate this narrows.
- [Timesheet Report guide](../../app/reports/timesheet-report/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Payable Hours, Payroll Time Review, Confirmed Zero.
