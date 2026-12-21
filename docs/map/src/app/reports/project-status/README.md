# src/app/reports/project-status

**Scope:** the Project status page, its server data source, the printable Activity Status matrix component it renders, and the data-source test. HTTP handlers live under [src/app/api/reports/project-status](../../../../../../src/app/api/reports/project-status/route.ts).

## Purpose

Print a person × day matrix of hours and completed quantity for one project. Every activity on the project contributes to the same cells, so one row is one person and one cell is that person's total for the day. Project effort includes External Team Member Logged Hours and quantities alongside Employees; the page also exposes a project picker with people, target quantity, actual quantity, and balance.

## Entry points

- [page.tsx](../../../../../../src/app/reports/project-status/page.tsx) is the client page. It loads the project list, loads the selected project's roster, and requests the matrix only after the user applies filters.
- [data-source.ts](../../../../../../src/app/reports/project-status/data-source.ts) is server-only. It builds picker rows, project metadata, the roster, the inclusive date list, and the matrix.
- [data-source.test.ts](../../../../../../src/app/reports/project-status/data-source.test.ts) pins the picker rollup for legacy and Work Period assignments.
- [ActivityStatusMatrix.tsx](../../../../../../src/components/reports/ActivityStatusMatrix.tsx) renders the printable document. The page imports its `ActivityStatusReport` type, which mirrors the server shape.

## Boundaries and decisions

| Area             | Contract                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Picker rows      | `fetchProjectStatusData` lists every project with `COALESCE(isDelete, 0) = 0`. Target comes from `unit_qty`; actual comes from all assignment rows keyed by `user_id` (Employee or External Team Member), so external hours/quantities count toward project actual quantity and people assigned. Balance is `target - actual` and may be negative.                                                            |
| Work Period rule | Assignments with `work_period_entries != null` sum `daily_entries.qty_done`; legacy assignments use stored `qty_completed`. The test shows a legacy stored 7 winning over a daily 99, and a Work Period stored 1 losing to daily 2 + 3. See [ADR-0038](../../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md).                                                                              |
| Roster           | The primary name source is the `project_team` JSON column, with the older `team_members` column as fallback. Explicit External Team Member records are read through `user_id` (fallback `id`) with `name`/`full_name`/`vendor_name`; Employee records keep their existing shape. Assignment users from `user_activity_assignments` are added, then unresolved names are looked up in `users` and `employees`. |
| Matrix source    | `fetchActivityStatusReport` reads every `logged_activity_assignments` row for the project and sums `daily_entries` in JavaScript, keyed by `user_id`, so External Team Member entries appear in the roster and matrix. The matrix label is always `All Activities`.                                                                                                                                           |
| Empty rows       | Every roster member gets a row even with no work in the window, so the printout shows the full team. Empty date cells are not created.                                                                                                                                                                                                                                                                        |
| Employee filter  | The page sends at most one `user_id`; the data source accepts an array and filters the finished rows.                                                                                                                                                                                                                                                                                                         |
| Totals           | Row totals sum the cell values. `hours_per_qty` uses Decimal `div`, rounds to one decimal, and reports 0 when quantity is 0 or the ratio is not finite.                                                                                                                                                                                                                                                       |
| Printing         | The page hides its header and controls with `print:hidden`, and the matrix owns the print layout. The Print button stays disabled until a report exists.                                                                                                                                                                                                                                                      |

## Workarounds and traps

- The page's Refresh button calls `projectsQuery.refetch()` only. It does not refetch the matrix. The error panel's Retry does refetch the matrix.
- The matrix reflects the last Apply, not the current form. Changing the project, employee, or dates leaves the old report on screen until Generate report is pressed; the project preview and roster update immediately.
- Reset clears the employee, restores the default dates, and clears the applied report. It leaves the selected project unchanged.
- Default dates use `toISOString()`: the first day of the current UTC month and today in UTC. A viewer outside UTC can see a different calendar day than their local date.
- `rangeDays` and the server's `expandDateRange` both count inclusively, but the page's day count comes from the form values while the matrix columns come from the server response. An invalid range is blocked client-side and rejected by the API.
- The `project_team` parse sits inside one `try`. Malformed JSON throws before the `team_members` fallback runs, so the roster falls back to assignment users rather than to the older column.
- Roster lookup uses `user_activity_assignments`; the matrix uses `logged_activity_assignments`. A user present only in the latter still gets a row through the safety net, but with a generic `User <id>` name unless the roster lookup found it.
- Missing optional tables are swallowed: the roster, assignments, users, and employees reads each have an empty catch. The matrix then renders empty or generic-name rows instead of failing.
- Matrix cell values floor negative or unparsable hours and quantities at 0. Picker actual quantity is also clamped at 0 after summing, while picker balance can still be negative.
- Every dated entry opens a day cell even when its clamped hours and quantity are 0. Duplicate entries for the same person and day accumulate.
- The matrix can be very wide: it renders every roster member and every day in the range, including members with no work.
- The page enables the matrix query with `staleTime: 0`, so a remount or new Apply refetches. The roster query is keyed by project id and has the usual 30-second stale time.

## Files

| File                                                                                          | Role                                                                                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [page.tsx](../../../../../../src/app/reports/project-status/page.tsx)                         | Filters, roster preview, applied matrix query, print action                                                  |
| [data-source.ts](../../../../../../src/app/reports/project-status/data-source.ts)             | Picker rollup, project metadata, roster resolution, date expansion, matrix aggregation                       |
| [data-source.test.ts](../../../../../../src/app/reports/project-status/data-source.test.ts)   | Legacy versus Work Period quantity proof for the picker; External Team Member inclusion in picker and matrix |
| [ActivityStatusMatrix.tsx](../../../../../../src/components/reports/ActivityStatusMatrix.tsx) | Printable matrix table and its styles                                                                        |

## Related context

- API map: [src/app/api/README.md](../../api/README.md). The list handler is [route.ts](../../../../../../src/app/api/reports/project-status/route.ts); the per-project roster/matrix handler is [[projectId]/route.ts](../../../../../../src/app/api/reports/project-status/%5BprojectId%5D/route.ts).
- Shared helpers: [src/lib/logged-hours.ts](../../../../../../src/lib/logged-hours.ts), [src/lib/money.ts](../../../../../../src/lib/money.ts).
- Report index: [../README.md](../README.md). Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
