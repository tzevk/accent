# src/app/reports/employee-report

**Scope:** the Employee Report page and the employee card it renders. The page is the only file in this folder; the API and roster assembly live in [src/app/api/reports/employee-report/route.ts](../../../../../../src/app/api/reports/employee-report/route.ts), and the card lives in [src/components/reports/EmployeeReportCard.tsx](../../../../../../src/components/reports/EmployeeReportCard.tsx).

## Purpose

Show one card per employee, with that employee's daily project activity rows. The server returns every roster employee, including employees with no rows, plus metadata counts. The page builds employee and project option lists, filters the cards in memory, and leaves column sorting and per-card totals to the card component.

## Entry points

- [page.tsx](../../../../../../src/app/reports/employee-report/page.tsx) fetches `/api/reports/employee-report` through React Query, gates access, and owns the search, employee, project, and date filters.
- Access accepts super-admin, `reports:read`, or the shared report field permission from `hasProjectActivitiesFieldPermission`.
- `EmployeeReportCard` receives an `EmployeeReportItem` and renders the sortable table; its row and item types are imported back into the page.

## Boundaries and decisions

| Area             | Contract                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roster scope     | The API assembles users plus employees and returns every roster employee. Employees with no rows stay in `data` with `rows: []` so metadata and the "Show empty" path can account for them.         |
| Metadata cards   | Employees, With Work, and Total Rows come from `meta`; when metadata is absent the employee count falls back to the returned array length.                                                          |
| Employee options | Built from every returned employee name, sorted alphabetically. The list therefore includes people whose card is hidden because they have no rows.                                                  |
| Project options  | Built from the returned rows, deduplicated by `project_code`, sorted by code, and labelled `code — name` when a project name exists.                                                                |
| Search           | Matches employee name or email first; a name match keeps every row that also passes the project and date filters. Otherwise the query must match project code, activity name, or sub-activity name. |
| Date range       | Compares ISO `YYYY-MM-DD` strings inclusively. A row without a date is dropped whenever either bound is set.                                                                                        |
| Project filter   | Compares `project_code` exactly against the selected option.                                                                                                                                        |
| Card contents    | The card owns its TanStack table, default date sorting, totals, and formatting. The page only passes filtered rows.                                                                                 |

## Workarounds and traps

- The early return `if (!hasAnyFilter && showEmpty) return employees;` is the only path that preserves empty employees. With any search, employee, project, or date filter active, `showEmpty` has no effect and empty cards are dropped after row filtering.
- When no filter is active and `showEmpty` is false, the code still maps every employee and removes those with zero matching rows. The toggle is therefore the only way to see the empty roster.
- The employee filter runs before search and row matching. Selecting employee A and typing employee B's name yields no cards, even though B exists in the options.
- Project options are derived only from rows. A project with no rows for any returned employee has no option, while employee options include people with no rows.
- Changing the date range or search changes the card row counts, but the metadata cards keep the server's unfiltered totals. The "N of M" label beside the filters is the only filtered count.
- The page has no staleTime guard tied to auth: the query runs while `authLoading` is still true and before `hasAccess` is known. The rendered access-denied screen is not the security boundary; the API enforces the 403.
- A debug block runs on every render with data: it logs `meta` and finds the fixed name `BHAVESH NAKTI`, then stringifies that employee's full payload. Treat it as leftover instrumentation and remove it when touching the page.
- `employeeOptions` reads `e.rows` without a guard, and `projectOptions` does the same. The API contract always supplies an array, so a hand-shaped response without `rows` would throw during option building.
- Filtering uses lexical string comparison for dates. An API row with a malformed or non-ISO date can pass or fail a range unexpectedly.
- The Clear button resets search, employee, project, both dates, and `showEmpty`; it does not refetch. Refresh does refetch.
- Card identity is `user_id`. If the API ever repeats one user id, React reuses one card and the duplicate is lost.
- Rows are not paginated at the page level. The card renders whatever rows survive the filters.

## Files

| File                                                                   | Role                                                                  |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/reports/employee-report/page.tsx) | Query, access gate, stats, option lists, in-memory filters, card list |

## Related context

- API map: [src/app/api/README.md](../../api/README.md). The route is [route.ts](../../../../../../src/app/api/reports/employee-report/route.ts) and its proof is [route.test.ts](../../../../../../src/app/api/reports/employee-report/route.test.ts).
- Shared card: [EmployeeReportCard.tsx](../../../../../../src/components/reports/EmployeeReportCard.tsx). Shared permission helper: [src/utils/report-permissions.ts](../../../../../../src/utils/report-permissions.ts).
- Report index: [../README.md](../README.md). Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
