# src/app/reports/project-activities

**Scope:** the Project Activities page and its pure tree builders, server data source, PDF/Excel templates, client download helper, and tests. The HTTP routes live under [src/app/api/reports/project-activities](../../../../../../src/app/api/reports/project-activities/route.js).

## Purpose

Show one client-facing work-log tree: Project → Discipline → Task → Member. A member carries quantity target, quantity done, planned and actual hours, status, remarks, and dated daily entries. Members include External Team Member work from `logged_activity_assignments` keyed by `user_id` even when `employee_id` is null, so project effort is complete. A date range filters member daily entries before rollups; a search and discipline tabs narrow the visible tree. The same tree feeds the PDF and Excel exports.

## Entry points

- [page.tsx](../../../../../../src/app/reports/project-activities/page.tsx) is the client page. It fetches the JSON endpoint, gates access on super-admin, `reports:read`, or the report field permission, then renders KPI cards, filters, and the expandable tree.
- [report-utils.ts](../../../../../../src/app/reports/project-activities/report-utils.ts) holds the shared transforms: `buildTree`, `applyDateRange`, `filterTree`, `computeKpis`, `uniqueDisciplines`, and display formatters. Routes use the same module.
- [data-source.ts](../../../../../../src/app/reports/project-activities/data-source.ts) is server-only. It reads projects, user names, `project_activities`, and the `logged_activity_assignments` view, then returns `ApiProject[]`.
- [client-export.ts](../../../../../../src/app/reports/project-activities/client-export.ts) fetches a download response and saves it as a blob file.
- [pdf-template.ts](../../../../../../src/app/reports/project-activities/pdf-template.ts) and [excel-template.ts](../../../../../../src/app/reports/project-activities/excel-template.ts) build export documents on the server.
- [data-source.test.ts](../../../../../../src/app/reports/project-activities/data-source.test.ts) pins the data-source total rules.

## Boundaries and decisions

| Area                | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server/client split | The page calls `/api/reports/project-activities`; the JSON route, the PDF route, and the Excel route import the server data source and `report-utils`. Templates are server-only.                                                                                                                                                                                                                                                                |
| Worker boundary     | The server query reads every `logged_activity_assignments` row for the project and maps by `user_id`; there is no Employee-link requirement or attribution filter, so External Team Member rows (including Work Period projections) are included in the tree, rollups, and exports (ADR-0042).                                                                                                                                                   |
| Date window         | The data source ignores its `FetchOptions` (`void options`). The consumers pass a range to `buildTree`, which filters each member's `daily_entries` through `applyDateRange`.                                                                                                                                                                                                                                                                    |
| Work Period rule    | A row with `work_period_entries != null` derives quantity from its daily entries and logs hours through `effectiveLoggedHours`. A legacy row keeps stored `qty_completed` unless that is falsy, and uses stored `actual_hours` when present, otherwise the daily-entry hours; see [ADR-0038](../../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) and [ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md). |
| Activity merge      | Assignment rows create tasks keyed by `activity_id`. `project_activities` rows add memberless tasks when neither the id nor the task-name/discipline pair already exists.                                                                                                                                                                                                                                                                        |
| Rollups             | `rollupStatus` treats zero scope as Not Started, full completion as Completed, and partial quantity as In Progress. `pending_assigned` counts only tasks whose rollup is Not Started, so partially started tasks add no pending scope.                                                                                                                                                                                                           |
| Tree filters        | Disciplines group case-sensitively after trimming. Search matches task names and member names; discipline matching is case-insensitive.                                                                                                                                                                                                                                                                                                          |
| Exports             | The PDF is self-contained HTML rendered by Puppeteer; the workbook uses ExcelJS with three sheets. Both receive the already-filtered tree and the computed KPIs.                                                                                                                                                                                                                                                                                 |

## Workarounds and traps

- `fetchProjectActivitiesData(options)` accepts dates but never uses them. Passing a range there returns every project.
- Optional reads are wrapped in empty `catch` blocks: a missing `project_activities` table, assignment view, users table, or employees table degrades to empty sections or `User <id>` names. Only the project query itself fails the request.
- `filterTree` recomputes project totals from the filtered discipline list, but it does not recompute a discipline's `total_assigned`/`total_done` after search removes its tasks. A search can therefore show fewer tasks while project quantity and KPI scope still include the hidden tasks. Filtering by discipline alone leaves totals equal to that discipline's full totals.
- The member row formats `planned_hours` and `actual_hours` through `fmtMinsHrs`, whose argument is minutes; the data source fills them from hour values and the Excel sheet prints the raw numbers. Treat the on-screen hours as a presentation inconsistency when comparing outputs.
- A date range recomputes `qty_completed` and `actual_hours` from in-range entries and drops non-matching entries. With no bounds, stored API totals survive, so a member with malformed dates can show different totals after any range is selected.
- The page's auto-expand effect opens every project and its first discipline once, guarded by a sticky flag. `collapseAll` then stays collapsed because open state is opt-in (`=== true`).
- `downloadReport` sends `start_date`, `end_date`, and `discipline`, but never the search text. A searched screen exports the larger date/discipline result.
- The export helper saves both formats as downloads. The PDF endpoint returns `Content-Disposition: inline`, yet the helper ignores the disposition type and uses the filename. This replaced a `window.open` path that popup blockers could suppress.
- ExcelJS is a `serverExternalPackages` entry. Importing `excel-template.ts` from a client component would pull it into the browser bundle.
- The Excel Activities sheet skips tasks with no members. The PDF and screen still list those tasks, so the exports can differ in task coverage.
- The page keeps a local copy of the field-permission parser instead of the shared `hasProjectActivitiesFieldPermission` helper used by the neighbouring reports. It accepts the legacy `project_reports` key as well.
- Unknown statuses fall back to the Not Started colour in both exports. The Excel member row prefers the member's API status, so an unrecognised member status also takes that fallback.

## Files

| File                                                                                            | Role                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/reports/project-activities/page.tsx)                       | Client tree, filters, KPI cards, expansion controls, export actions                                   |
| [report-utils.ts](../../../../../../src/app/reports/project-activities/report-utils.ts)         | API-to-tree transformation, date filtering, rollups, KPIs, formatting                                 |
| [data-source.ts](../../../../../../src/app/reports/project-activities/data-source.ts)           | Server SQL reads and Work Period/legacy total selection                                               |
| [data-source.test.ts](../../../../../../src/app/reports/project-activities/data-source.test.ts) | Pins legacy totals, Work Period overrides, invalid-entry handling, and External Team Member inclusion |
| [client-export.ts](../../../../../../src/app/reports/project-activities/client-export.ts)       | Blob download and filename recovery for both formats                                                  |
| [pdf-template.ts](../../../../../../src/app/reports/project-activities/pdf-template.ts)         | Inline-style HTML for the Puppeteer PDF route                                                         |
| [excel-template.ts](../../../../../../src/app/reports/project-activities/excel-template.ts)     | Summary, Activities, and Project Rollup workbook sheets                                               |

## Related context

- API map: [src/app/api/README.md](../../api/README.md); the JSON route is [route.js](../../../../../../src/app/api/reports/project-activities/route.js), the PDF route is [download/route.ts](../../../../../../src/app/api/reports/project-activities/download/route.ts), and the Excel route is [download/excel/route.ts](../../../../../../src/app/api/reports/project-activities/download/excel/route.ts).
- Logged-hour helpers: [src/lib/logged-hours.ts](../../../../../../src/lib/logged-hours.ts); PDF guard: [src/lib/pdf-request-guard.ts](../../../../../../src/lib/pdf-request-guard.ts); escaping: [src/lib/escape-html.ts](../../../../../../src/lib/escape-html.ts).
- Report index: [../README.md](../README.md). Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
