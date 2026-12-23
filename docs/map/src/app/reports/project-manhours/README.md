# src/app/reports/project-manhours

**Scope:** the Project-wise Manhours client page, its client-safe model, the month cell, and the rendered page test. The server projection lives in [data-source.ts](../../../../../../src/app/reports/project-manhours/data-source.ts); the HTTP handler lives under [src/app/api/reports](../../api/README.md).

## Purpose

Compare actual Project effort across one Indian financial year. The page shows one row per Project with twelve April–March month columns, a Project annual total, monthly totals, and a grand total. It searches by Project name, number or client, optionally reveals zero-hour Projects, and sorts any month or the annual total numerically. Project labels, month headings, annual totals and the totals row stay fixed while the matrix scrolls. Hours are **Logged Hours**: uncapped effective Project effort including overtime and External Team Members (ADR-0042). They are not billing, attendance, estimates, or Payable Hours.

## Entry points

- [page.tsx](../../../../../../src/app/reports/project-manhours/page.tsx) is the client page: access guard, financial-year picker, report query, search and zero-hour controls, sortable sticky matrix, and its states.
- [model.ts](../../../../../../src/app/reports/project-manhours/model.ts) is client-safe and imports no database code. It owns the `ProjectRow` and `Report` payload shapes, the IST current year, month labels, financial-year label, unrounded totals, display formatting, and `selectView`.
- [hours-cell.tsx](../../../../../../src/app/reports/project-manhours/hours-cell.tsx) renders one month cell. Its populated branch is deliberately separate so the contributor breakdown can extend it without changing the table.
- [page.test.tsx](../../../../../../src/app/reports/project-manhours/page.test.tsx) renders the real page with realistic payloads. It covers each access grant, the IST default year, year changes, month headers, Project identity, decimals and dashes, footer totals, zero-row hiding, search across name/number/client, combined search and toggle, filtered unrounded totals, pointer and keyboard sorting with empty cells as zero, the focusable scroll region, empty and failed states, retry, and loading.

## Boundaries and decisions

| Area           | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Access         | The page and the API use the Project Status rule: super admin, `reports:read`, or the Project Activities report field grant. [report-permissions.ts](../../../../../../src/utils/report-permissions.ts) also accepts the legacy `project_reports` key and `view` or `edit`. The page shows Access Denied and fetches nothing without a grant; the API answers 401 without a session and 403 without a grant. Hiding controls is never the security boundary. |
| Financial year | A financial year is named by its starting calendar year. `2026` means 1 April 2026 through 31 March 2027, with the next 1 April as the exclusive upper bound. The current year comes from the Asia/Kolkata date, so January–March still select the previous year. The picker offers the current year and earlier years down to 2000. The API rejects invalid years.                                                                                          |
| Months         | Twelve columns, April first. Labels always carry the calendar year, for example `Apr 2026`, `Jan 2027`, `Mar 2027`.                                                                                                                                                                                                                                                                                                                                          |
| Payload        | `Report` is `{ year, months, rows }`, wrapped by the API as `{ success, data }`. `ProjectRow` is `{ id, name, number, client, hours, total }`; `id` is the stable Project identity, `client` is kept for search, `hours` has twelve unrounded values, and `total` is the unrounded annual sum. The API returns every non-deleted Project including zero-hour rows.                                                                                           |
| Rows           | The page shows Project name and number together, keyed by `id`. It hides zero-hour rows by default and the toggle reveals them, whatever their status; the API already excludes deleted Projects. Search matches name, number or client, case-insensitively, and combines with the toggle. Completed and inactive Projects with hours stay visible because the API does not filter by status or viewer membership.                                           |
| Totals         | Month and grand totals are summed from the visible rows' raw month values, not from rounded cells or from `row.total`. Each Project's annual total is also summed from its months. Display uses two decimals and an em dash for exact zero. A total is rounded only after aggregation.                                                                                                                                                                       |
| View selection | `selectView(rows, { search, showZeroHours, sort })` in `model.ts` returns the ordered rows, unrounded monthly and grand totals, the matched count and the hidden zero-hour count. The page and the Excel download (#537) call it so the workbook keeps the screen's selection and order. Sorting is numeric and stable; empty cells count as zero.                                                                                                           |
| States         | Access loading, report loading, denied, empty, and failed are distinct. A direct 401/403 from the API renders the denied state. A failed request shows its message and a Retry action, never a zero matrix. An empty year says no Projects have Logged Hours.                                                                                                                                                                                                |
| Details seam   | Populated month cells are rendered by `HoursCell`. The contributor breakdown is out of scope here; when it lands, only that populated branch should become interactive.                                                                                                                                                                                                                                                                                      |

## Workarounds and traps

- The API intentionally includes zero-hour Projects so the toggle can reveal them. Do not "fix" the payload by filtering on the server, and do not describe the table as showing every Project while zero rows are hidden.
- The scroll region is the sticky ancestor: header cells stick to the top, the Project and annual-total columns to the sides, and the totals row to the bottom. Sticky cells need opaque backgrounds and print resets, or scrolled values show through.
- `totals` reads `hours`, not `row.total`, so a stale annual total cannot change the footer. Keep both values unrounded in the payload.
- `currentYear` uses the shared IST helper from `src/lib/work-periods.ts`. A UTC-based year or month would be wrong for the last 5.5 hours of 31 March.
- The picker floor is `EARLIEST_FINANCIAL_YEAR` (2000); it is a navigation bound, not a claim that data exists then.
- The page's year value is a number. The native select keeps numeric option values; do not switch it to a text field, or invalid years reach the API.

## Files

| File                                                                                | Role                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/reports/project-manhours/page.tsx)             | Guard, year picker, query, matrix, states                           |
| [model.ts](../../../../../../src/app/reports/project-manhours/model.ts)             | Payload types, IST year, month labels, totals, hour formatting      |
| [hours-cell.tsx](../../../../../../src/app/reports/project-manhours/hours-cell.tsx) | Month cell; populated branch is the future details seam             |
| [page.test.tsx](../../../../../../src/app/reports/project-manhours/page.test.tsx)   | Rendered grants, year changes, totals, zero rows, states            |
| [data-source.ts](../../../../../../src/app/reports/project-manhours/data-source.ts) | Server projection over the full Logged Hours history (server slice) |

## Related context

- [Reports index](../README.md); API map: [src/app/api/reports](../../api/README.md).
- Logged Hours and worker attribution: [GLOSSARY.md](../../../../../../GLOSSARY.md), [logged-hours-source.ts](../../../../../../src/lib/logged-hours-source.ts).
- Recorded Work Periods: [ADR-0038](../../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md). External Team Members: [ADR-0042](../../../../../../docs/adr/0042-external-team-members.md).
- Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md).
