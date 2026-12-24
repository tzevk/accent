# src/app/api/reports/

**Scope:** the read-only report HTTP surface for attendance, client balance, employees, utilization, manhours billing, project activities, project manhours, project status, sales register, and Employee or External Team Member timesheets.

Two report families have their own guides because their gates and command surfaces differ: [Lead Audit](lead-audit/README.md) and [Company Monthly Cost](company-monthly-cost/README.md). The routes here share the legacy `reports:read`-or-field-grant gate.

## Entry points

| Route                                                                                                                            | View                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [`attendance-report/route.ts`](../../../../../../src/app/api/reports/attendance-report/route.ts)                                 | Month matrix; no params returns month-picker meta.                                                      |
| [`client-balance/route.ts`](../../../../../../src/app/api/reports/client-balance/route.ts)                                       | Client balance sheet; optional date range.                                                              |
| [`client-balance/detail/route.ts`](../../../../../../src/app/api/reports/client-balance/detail/route.ts)                         | One client's invoices, receipts, issues, quotations, and receivables.                                   |
| [`employee-report/route.ts`](../../../../../../src/app/api/reports/employee-report/route.ts)                                     | Every roster person and their daily work rows.                                                          |
| [`employee-utilization/route.ts`](../../../../../../src/app/api/reports/employee-utilization/route.ts)                           | Monthly utilization rows and totals.                                                                    |
| [`employee-utilization/projects/route.ts`](../../../../../../src/app/api/reports/employee-utilization/projects/route.ts)         | One employee's project breakdown.                                                                       |
| [`employee-utilization/download/route.ts`](../../../../../../src/app/api/reports/employee-utilization/download/route.ts)         | Utilization Excel.                                                                                      |
| [`manhours-billing/route.ts`](../../../../../../src/app/api/reports/manhours-billing/route.ts)                                   | Monthly or annual billing rows.                                                                         |
| [`manhours-billing/download/route.ts`](../../../../../../src/app/api/reports/manhours-billing/download/route.ts)                 | Billing Excel.                                                                                          |
| [`project-activities/route.js`](../../../../../../src/app/api/reports/project-activities/route.js)                               | Project → discipline → activity → member tree.                                                          |
| [`project-activities/download/route.ts`](../../../../../../src/app/api/reports/project-activities/download/route.ts)             | PDF through Chromium.                                                                                   |
| [`project-activities/download/excel/route.ts`](../../../../../../src/app/api/reports/project-activities/download/excel/route.ts) | Excel through `exceljs`.                                                                                |
| [`project-manhours/route.ts`](../../../../../../src/app/api/reports/project-manhours/route.ts)                                   | Project × April–March Logged Hours matrix for one financial year.                                       |
| [`project-manhours/contributors/route.ts`](../../../../../../src/app/api/reports/project-manhours/contributors/route.ts)         | Contributor breakdown behind one Project month cell.                                                    |
| [`project-manhours/download/route.ts`](../../../../../../src/app/api/reports/project-manhours/download/route.ts)                 | The current matrix view as Excel.                                                                       |
| [`project-status/route.ts`](../../../../../../src/app/api/reports/project-status/route.ts)                                       | One row per non-deleted Project.                                                                        |
| [`project-status/[projectId]/route.ts`](../../../../../../src/app/api/reports/project-status/%5BprojectId%5D/route.ts)           | Project header plus roster, or a person × day matrix.                                                   |
| [`sales-register/route.ts`](../../../../../../src/app/api/reports/sales-register/route.ts)                                       | Invoice register with tax, receipts, and receivables.                                                   |
| [`timesheet-report/route.ts`](../../../../../../src/app/api/reports/timesheet-report/route.ts)                                   | One Employee's or External Team Member's monthly timesheet; `employee_id` or `externalUserId` selector. |
| [`timesheet-report/download/route.ts`](../../../../../../src/app/api/reports/timesheet-report/download/route.ts)                 | Timesheet Excel built from the same selected payload.                                                   |

## Access gate

- These routes call `getCurrentUser` and accept a super admin, a user with `reports:read`, or a user holding the report field grant.
- The field grant is `field_permissions.modules.reports.sections.report_access.fields.project_activities.permission` equal to `view` or `edit`. The legacy `project_reports` key counts too. [`src/utils/report-permissions.ts`](../../../../../../src/utils/report-permissions.ts) owns that rule.
- The field grant is a report permission, not Project membership. It opens these report payloads; it does not open a Project workspace.
- Project Activities PDF and Excel reimplement the field-permission parser locally instead of calling the helper. They accept the same two keys and `view`/`edit`.
- Every route returns 401 without a session and 403 when no gate matches. There is no per-client or per-project scoping inside these reports.

## Projection boundary

- Routes validate query shape and select a view. The projection lives in `src/app/reports/<report>/data-source.ts`, shared with the page or export where the report uses one.
- Worker attribution follows [src/lib/logged-hours-source.ts](../../../../../../src/lib/logged-hours-source.ts). `resolveLoggedHoursAttribution` resolves Employee first, then External Team Member (explicit `work_periods.external_user_id` or vendor-linked account with no Employee), else unattributed. Project-effort reports (`project-activities`, `project-status`) and project work-log views include External Team Member rows; Employee-only reports (attendance, employee utilization, payroll, manhours billing assignment hours, company monthly cost) keep only `kind === 'employee'`. The Timesheet report uses explicit selectors instead of attribution matching (ADR-0042).
- `timesheet-report` JSON without a complete selector/month pair returns metadata: active employees, eligible External Team Members, and months. `employee_id=<id>&month=YYYY-MM` uses the attendance-backed Employee source; `externalUserId=<id>&month=YYYY-MM` uses the project-hours-only External source. Supplying both is 400; malformed id/month is 400; a non-vendor-linked external id is 404; without reports access both are 403. The download route uses the same gate and selectors, requires a selector plus month, and builds the same payload into Excel.
- `fetchTimesheetMeta` External options require active non-deleted vendor-linked accounts with no Employee link, a live Vendor, and either an External Team Member record on a live Project Team or positive effective Logged Hours. The external picker fails soft. Direct external Timesheet reads intentionally ignore User/Vendor status and deletion so historical Timesheets remain reachable for disabled/soft-deleted accounts; only a missing or non-vendor account returns null/404.
- Most reads use `query()` from [`src/utils/database.js`](../../../../../../src/utils/database.js), which acquires and releases a pooled connection per call. No report holds a connection.
- Report pages under `src/app/reports/` call these routes and often import the same `data-source` module; `src/app/api/admin/dashboard-summary/route.ts` reuses report data sources rather than these HTTP routes.
- [`attendance-report/data-source.ts`](../../../../../../src/app/reports/attendance-report/data-source.ts) reuses the canonical Logged Hours module and the payroll roster; Punch spans come from `src/lib/time-present`. It pads the Punch fetch one day on each side, then ships only month-scoped data.
- [`employee-report/route.ts`](../../../../../../src/app/api/reports/employee-report/route.ts) unions `users` and `employees` into one roster, then explodes `logged_activity_assignments.daily_entries` into one row per dated entry. A malformed JSON blob yields one skeleton row with zero hours.
- [`client-balance/route.ts`](../../../../../../src/app/api/reports/client-balance/route.ts) merges invoices, payment entries, quotations, receivables, and payment issues. It canonicalizes names through `companies` and `vendors`, so every master entity appears even with no transactions. Period and opening/closing balances exist only when both dates are supplied.
- [`sales-register/route.ts`](../../../../../../src/app/api/reports/sales-register/route.ts) joins invoices to a name-matched company and to aggregated receipts. It recomputes GST with `src/lib/money` and skips an invoice whose gross amount is `NULL`, not one that is zero.
- [`project-manhours/data-source.ts`](../../../../../../src/app/reports/project-manhours/data-source.ts) reads canonical `work_periods` and the base `user_activity_assignments.daily_entries`, never the merged projection or `actual_hours`. It splits Work Periods at IST midnights through `src/lib/work-periods`, attributes workers through `src/lib/logged-hours-source` (exported for the contributor breakdown), and returns every non-deleted Project, including zero-hour and completed rows.
- [`project-manhours/contributors/route.ts`](../../../../../../src/app/api/reports/project-manhours/contributors/route.ts) reuses that data-source and the same gate for one Project month cell. `fetchProjectManhoursContributors` first checks the live Project, then pushes the Project id and the April–March month into the Work Period overlap bounds and the legacy `daily_entries` text prefilter, so it never loads the whole year. It groups the remaining records by worker identity (`kind` and `id`), keeps unrounded hours, and returns `{ contributors, total }` ordered by hours descending. The breakdown shares the IST split and attribution with the matrix, so it foots to the selected cell.
- [`project-status/[projectId]/route.ts`](../../../../../../src/app/api/reports/project-status/%5BprojectId%5D/route.ts) returns a roster when either date is missing. With both dates it sums every activity into one cell per person-day; roster users with no work still get zero rows.
- [`project-activities/route.js`](../../../../../../src/app/api/reports/project-activities/route.js) labels `total_in_db` and `total_returned` with the same array length. The value is the returned row count, not a database count.

## Exports

- Excel routes use `exceljs`, listed in `next.config.ts` as a server external. They return `.xlsx` bytes with `Content-Disposition` and `Cache-Control: no-store`; filenames come from the report's `excel-template` module.
- Project Activities PDF launches `puppeteer` with `@sparticuz/chromium` on Vercel and a local browser elsewhere. It pre-renders HTML, blocks non-local requests, sets `maxDuration = 60`, and closes the browser in `finally`.
- The Lead Audit workbook is a separate route with `reports:export`; see the [Lead Audit guide](lead-audit/README.md).
- Exports and JSON routes duplicate their gate code. A permission change must land in every handler, not only the shared helper.

## Traps

- Attendance, utilization, manhours, and timesheet return meta when their required filters are absent. Client balance and sales register instead run with no date bound. A supplied malformed month or id is normally 400; client-balance and sales-register date strings pass to SQL without format validation.
- Timesheet employee and external selectors are mutually exclusive. A missing employee still returns 200 with `data.employee = null`; a non-vendor external id returns 404. External Timesheets have no attendance fallback, omit attendance/leave counts, derive worked days from positive Logged Hours, and still emit calendar day types and zero-hour grids. The self-service `/api/me/timesheet` route stays Employee-link-only.
- Manhours billing excludes External Team Member rows from assignment Logged Hours, but its legacy Project Manhours tab input (`projects.project_manhours_list`) is a separate configured-hours source and can still carry manually entered external/vendor rows; the exclusion is not a filter over manual tab hours. Company monthly cost and payroll allocation exclude External Team Member assignment hours.
- `project-manhours` names a financial year by its April start year (`2026` is April 2026–March 2027) and defaults to the current IST year. A non-four-digit value, a year before 2000, or a future year is 400. The payload is `{ success, data: { year, months, rows } }`; every month label carries its calendar year.
- `project-manhours/contributors` requires `projectId` and `month` (0 April through 11 March); `year` defaults like the matrix. A malformed year, Project id or month is 400, a missing or deleted Project is 404, and a live Project with no records is 200 with an empty contributor list and `total: 0`.
- `project-manhours/download` takes `year`, `search`, `zeroHours` (0 or 1), and `sort` (0–11 or `total`) with `direction`. `parseViewOptions` and `selectView` in the report's `model.ts` own that contract for page and server. A malformed selection is 400, never a silently unfiltered workbook.
- A lone `from` or `to` in project status is treated as no range; the other value is ignored.
- An invalid `projectId` in project status returns 404, although its helper is named `notFound` and the code comment calls the shape invalid.
- `attendance-report` returns `{ meta, data: null }` without a month; with a month it returns `{ data }` and no meta. Clients must branch on the presence of the month, not on a status field.
- `employee-report` includes every user and employee row, including people with no assignments. That roster contains names and emails; treat the payload as personal data.
- The utilization and attendance reports share payroll's roster and hours rules. Their figures must agree with payroll; see [ADR-0003](../../../../../../docs/adr/0003-employee-utilization-formula-and-source.md), [ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md), and [ADR-0029](../../../../../../docs/adr/0029-attendance-report-in-out-first-last-punch.md).
- Several routes answer 500 with the raw database message. Do not surface those messages to end users.
- The timesheet download builds a workbook even when the Employee or External Team Member or month has no data; it does not 404. For an External Team Member it uses the same payload as the JSON route, names the file `Timesheet_External_<NAME>_<MONTH>.xlsx`, omits the Attendance row/attendance summary, and keeps the grid's 20-project-row limit versus Excel's all-projects-with-hours behavior.
- Report pages live under `src/app/reports/`; the API route and the page often share one data-source module. Change the projection there, not in a second SQL copy.

## Test evidence

- [`employee-report/route.test.ts`](../../../../../../src/app/api/reports/employee-report/route.test.ts) covers auth, the roster union, daily-entry explosion, malformed JSON, and meta counts.
- [`project-status/[projectId]/route.test.ts`](../../../../../../src/app/api/reports/project-status/%5BprojectId%5D/route.test.ts) covers the roster/matrix split, cross-activity day sums, employee narrowing, date validation, and permission fallback.
- [`project-manhours/route.test.ts`](../../../../../../src/app/api/reports/project-manhours/route.test.ts) covers 401/403, each grant including the legacy field key, the IST default at the April boundary, invalid years, and synthetic totals for duplicate Project names, multi-row history, leap day, midnight, fractions, overtime, External Team Members, zero-hour rows, and the 31 March/1 April split.
- [`project-manhours/contributors/route.test.ts`](../../../../../../src/app/api/reports/project-manhours/contributors/route.test.ts) covers 401/403, each grant including the legacy field key, invalid year/Project/month selections, deleted Projects, same-name workers, unrounded fractions, the 6.25 Employee plus 2.25 External Team Member = 8.50 reconciliation, empty months, and the generic 500.
- [`project-manhours/download/route.test.ts`](../../../../../../src/app/api/reports/project-manhours/download/route.test.ts) reads real workbook output: grants, 401/403, malformed selections, numeric types and formats, row order, headings, and totals summed before rounding.
- [`project-manhours/data-source.test.ts`](../../../../../../src/app/reports/project-manhours/data-source.test.ts) covers the IST split, year parsing, worker attribution, and the Project/month-scoped contributor grouping, including boundary slices, fractions, empty months, and missing or deleted Projects.
- [`timesheet-report/route.test.ts`](../../../../../../src/app/api/reports/timesheet-report/route.test.ts) and [`download/route.test.ts`](../../../../../../src/app/api/reports/timesheet-report/download/route.test.ts) cover the gate, meta with External picker options, mutually exclusive selectors, malformed/null/404 outcomes, Employee payload preservation, and shared External JSON/Excel payloads.
- Data-source tests sit under `src/app/reports/<report>/`; page tests cover the client views. See the [verification map](../../../../../../docs/agents/verification-map.md).

## Related context

- [Lead Audit guide](lead-audit/README.md) — strict report plus Lead read gate, section routes, export.
- [Company Monthly Cost guide](company-monthly-cost/README.md) — financial source gates and payroll commands.
- [Lead Audit design](../../../../../../docs/app/reports/lead-audit-design.md) and the operator guides under `docs/app/reports/`.
- External Team Member boundary: ADR-0042. Project effort versus Employee-only reader split is described in [src/lib/README.md](../../../lib/README.md) and each affected report guide.
- [ADR index](../../../../docs/adr/README.md) for report, payroll, and accounting decisions.
- [API map](../README.md) links the sibling route areas.
