# src/server/leaves

**Scope:** Leave-balance reads, monthly Attendance Summary projection, and manual attendance Sandwich reconciliation. All files in this folder are covered here. [allowances.ts](../../../../../src/server/leaves/allowances.ts) owns admin edits to yearly totals.

These modules read the shared MariaDB pool or a caller-provided connection. They do not open nested transactions. The attendance and leave routes hold the Employee mutex and transaction while calling them.

## Entry points

| File                                                                                      | Responsibility                                                                                 | Callers                             |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------- |
| [balances.ts](../../../../../src/server/leaves/balances.ts)                               | Leave type and ledger balance summary for one User and year                                    | `api/leaves/balances`               |
| [attendance-summary.ts](../../../../../src/server/leaves/attendance-summary.ts)           | Rebuilds `employee_attendance_summary` for touched months                                      | `api/attendance`, `api/leaves/[id]` |
| [manual-sandwich.ts](../../../../../src/server/leaves/manual-sandwich.ts)                 | Converts bracketed Weekly Off or Holiday days to leave, or reverses the exact prior conversion | `api/attendance`, `api/leaves/[id]` |
| [attendance-summary.test.ts](../../../../../src/server/leaves/attendance-summary.test.ts) | Unit proof of counting rules, month bounds, and malformed-result handling                      | `vitest`                            |

## Attendance Summary

`employee_attendance` is the source. The summary row is derived. `refreshAttendanceSummaries` reads the whole month, not only the posted dates, then either deletes the month summary or upserts it.

Counting rules:

- `P`, `A`, `WO`, and `H` add one whole day to their counters.
- `PL`, `CL`, `SL`, and `EL` add the row's `leave_days` fraction. `NULL` means one full legacy day.
- `LWP` and `UL` add the same fraction to the LWP total.
- `HD` always adds one half-day. A positive `leave_days` also adds that unpaid fraction to LWP.
- Overtime hours add to the overtime total. Overtime is not a separate Present count.
- Worked hours use the stored in/out span, default 09:00–17:30, minus idle minutes. `HD` credits half. Leave statuses add no worked hours.

The query result shape is checked. A non-row result throws instead of deleting the month. Month bounds are start-inclusive and next-month-exclusive.

## Manual Sandwich

`reconcileAttendanceSandwich` reads neighbouring persisted dates, bounded to ±365 days around the posted dates. It evaluates only leave/off runs touching a posted date or its immediate neighbour.

- A persisted conversion is grouped under its original `WO` or `H` status.
- A half-day leave is treated as `HD` for bracket detection and never brackets a Sandwich.
- A still-bracketed off-day becomes one leave allocation through `allocateLeaveDates`.
- The row stores `sandwich_original_status`, `sandwich_leave_type_id`, and `sandwich_balance_days` as provenance.
- A changed bracket reverses exactly the recorded debit with `reverseLeaveBalances`, then restores the original status.
- `existingOnly` suppresses new conversions. Leave reversal uses it so a cancelled application cannot start a new charge before the attendance save runs.
- Legacy `Leave #N` remarks protect dates still covered by an approved application. Those rows are never rewritten.
- A durable `leave_application_id` wins. Manual code never moves its balance or rewrites the row.

Incomplete or changed provenance fails closed with `ManualSandwichError`. The code refuses to guess a leave type, day count, or original status.

## Leave balances

`getLeaveBalanceSummary` re-establishes the Employee link from `users.employee_id` joined to a non-deleted `employees` row. A missing or stale link throws `LeaveBalanceError` 409 `employee_link_required`.

- Only Paid Leave (`PL`) and Earned Leave (`EL`) are reported. Casual, Sick, and unpaid types stay active for attendance entry and history.
- `employee_leaves.year` is the Leave Year start: 2026 means April 2026 to March 2027. [leave-year.ts](../../../../../src/lib/leave-year.ts) is the only date-to-year rule.
- A type uses its ledger row for the year. Without one it uses `default_annual_quota`: 21 for Paid Leave until an administrator changes it, 0 for Earned Leave. Paid Leave without a row is the joiner share of that quota: someone who joins mid-year gets a twelfth for each month from joining to March, rounded to the nearest half day.
- A non-quota type is an explicit zero, not the configured quota.
- Remaining days are `max(0, total - used)` per type. Totals sum the per-type remainders.
- The default year is the current Leave Year in IST. Accepted years are 2000 through 2100.
- Changing the Paid Leave default updates current and future rows that still hold the old automatic total, which is the Employee's share for the row's Leave Year. Rows with another total are individual and stay.
- Approval audits before version 4 key balances by calendar year. Reversal converts them with the same evidence rule as the `paid_and_earned_leave_policy` migration.
- `paid_and_earned_leave_policy` turns existing Earned Leave records into Paid Leave: every EL balance is zeroed and its used days count as used PL in the same Leave Year, while applications, approval audits, attendance status, Sandwich debits and monthly summaries are relabelled to PL. Earned Leave remains for new days an administrator gives.

## Transaction and connection contract

- `attendance-summary.ts` and `manual-sandwich.ts` receive a `PoolConnection`; the caller must hold `lockLeaveEmployee` and the transaction.
- Neither file calls `beginTransaction`, `commit`, or `rollback`.
- Both wrap the supplied connection in Drizzle. They issue SQL through `execute`.
- `balances.ts` accepts a `Pool` or `PoolConnection`. It is read-only and opens no transaction.
- Attendance and leave routes call Sandwich reconciliation before summary refresh, so the summary reflects converted statuses.

## Related context and proof

- [Sandwich leave: warn then deduct](../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)
- [Attendance summary unit tests](../../../../../src/server/leaves/attendance-summary.test.ts) cover leave fractions, overtime, and the empty-month delete.
- `e2e/specs/leave-workflows.spec.ts` and `e2e/specs/employee-time.spec.ts` exercise the route-level flows.
- The leave route owns the mutex around application review and attendance writes; see `src/app/api/leaves/[id]/route.ts` and `src/app/api/attendance/route.js`.
