# src/app/employees/attendance

**Scope:** the monthly attendance grid, its deep-link contract, punch and salary lookups, and its two test suites. HTTP handlers live under [src/app/api/attendance](../../../../../../src/app/api/attendance).

## Purpose

Edit one month of employee attendance as a matrix. Each cell holds an authored status plus optional device times, payable OT, and remarks. The page can import punch evidence as a starting point and export the month as CSV.

## Entry points

| File                                                                          | Role                                                                                                                                |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/employees/attendance/page.jsx)           | Guarded grid, month navigation, bulk actions, entry modal, save, CSV. Wrapped in `Suspense` for `useSearchParams`.                  |
| [page.test.jsx](../../../../../../src/app/employees/attendance/page.test.jsx) | JSDOM tests for punch prefill/conflicts, payable OT labels, approval codes, Saturday marking, and server-classified Sandwich saves. |
| [page.test.tsx](../../../../../../src/app/employees/attendance/page.test.tsx) | Deep-link month test and OT-amount pricing from the selected month's nested salary profile.                                         |

## Boundaries and decisions

- The page requires `employees:read` through `AccessGuard`. The payroll salary-batch read is an additional check: `is_super_admin` or `payroll:read`. Without it the grid still works; export leaves OT amounts blank.
- Employees come from `/api/employees/list?status=active&limit=500`. The month comes from `/api/attendance?month=YYYY-MM` (`summary` plus `punchDays`); holidays from `/api/masters/holidays?year=…&include_optional=false`.
- `?employee_id=<employees.id>&month=YYYY-MM` pins the grid to one employee and seeds the month. `month` must match `^\d{4}-(0[1-9]|1[0-2])$`; the pickers remain authoritative after load.
- A punch on an empty cell is prefilled as `P` with device times and OT, and marks the bar unsaved so the times can be posted. An authored status always wins. See [ADR-0007](../../../../../../docs/adr/0007-device-punches-override-stored-times.md).
- Saturdays use `isWeeklyOff` ([ADR-0004](../../../../../../docs/adr/0004-unified-weekly-off-rule.md)); holidays win on collision. “Fill Present” and Saturday marking fill empty cells only. “Mark Sundays WO” and “Mark Holidays” overwrite existing statuses.
- Save posts every authored cell as-is. The server owns Sandwich conversion/reversal ([ADR-0005](../../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)); the page reloads the returned rows instead of guessing.
- `computeAttendanceSummary` in [attendance-summary.ts](../../../../../../src/lib/attendance-summary.ts) owns payable days, hours, and payable OT. The grid shows hours only; amounts appear in CSV and payroll using the client salary-sheet formula.

## OT and CSV rules

- Modal OT is every hour beyond 8h/day; there is no minimum gate. OT amount = `2 × (Basic + DA) ÷ (days in month × 8) × OT hours`, rounded half-up to whole rupees.
- The payable OT column and tooltip come from the shared helper, so the formula text cannot drift.
- CSV adds OT amount only when the selected month's profile has `basic_plus_da`, `basic`, or `da`. The batch endpoint must return `state: 'selected'` and a nested `profile`; unavailable or ambiguous entries render a blank amount, never zero.
- The second test suite proves July's nested profile prices July even when the server's current month is August.

## Workarounds and traps

- The salary batch response is race-guarded by a request counter; a stale response for a previous month must not repopulate prices.
- `getStatusInfo` falls back to Present styling for an unknown status code. Treat the raw status as authoritative, not the badge.
- The page adds a deep-link-filtered row count but the footer compares filtered employees with all loaded employees.
- The `Suspense` wrapper is required because the inner page reads `useSearchParams`; it is not a data-loading boundary.
- Attendance codes include approval-introduced `EL`, `UL`, and `OT`; the summary folds `UL` into LWP and counts `OT` as present with its OT hours.

## Related context

- [Employees](../README.md), [dashboard](../../dashboard/README.md), [reports attendance grid](../../reports/attendance-report/README.md).
- [Coding standards](../../../../../../CODING_STANDARDS.md), [glossary](../../../../../../GLOSSARY.md).
