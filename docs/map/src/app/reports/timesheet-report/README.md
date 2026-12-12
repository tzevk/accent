# src/app/reports/timesheet-report

**Scope:** the admin Monthly Time Sheet page, the shared grid renderer, the server data source, the Excel template, and their tests. HTTP routes live in [src/app/api/reports/timesheet-report](../../../../../../src/app/api/reports/timesheet-report/route.ts) and [download](../../../../../../src/app/api/reports/timesheet-report/download/route.ts).

## Purpose

Render one employee's month as the company's timesheet matrix: every calendar day as a column, attendance status and daily man-hours rows, month-scoped project/activity rows, overtime, totals, and signatures. The admin page and the self-service page render the same grid so private and admin views agree.

## Entry points

- [page.tsx](../../../../../../src/app/reports/timesheet-report/page.tsx) is the admin page: employee/month pickers, requested `?employee_id=&month=` defaults, access gate, and Excel download.
- [timesheet-grid.tsx](../../../../../../src/app/reports/timesheet-report/timesheet-grid.tsx) is presentation-only and also imported by [src/app/user/timesheet/page.tsx](../../../../../../src/app/user/timesheet/page.tsx).
- [submission-summary.tsx](../../../../../../src/app/reports/timesheet-report/submission-summary.tsx) renders live Logged Hours beside the recorded submitted Payable Hours (`Not submitted`, `Unavailable`, or the recorded figure, including an explicit `0.00`) in both the admin report and My Timesheet.
- [data-source.ts](../../../../../../src/app/reports/timesheet-report/data-source.ts) is server-only. It exports day/summary/project-hour transforms plus `fetchTimesheetMeta` and `fetchTimesheetData`.
- [excel-template.ts](../../../../../../src/app/reports/timesheet-report/excel-template.ts) builds the server workbook; ExcelJS is a server external package.
- [data-source.test.ts](../../../../../../src/app/reports/timesheet-report/data-source.test.ts) pins the day rules, IST metadata, month bounds, and project-hour capping.

## Boundaries and decisions

| Area                    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Day matrix              | `buildDays` always emits every day of the month. Attendance supplies status, leave fraction, overtime, and recorded off/holiday flags; a missing row keeps `status: null`. Month bounds use the real last calendar day.                                                                                                                                                                                                         |
| Weekly off              | Without an attendance row, `isWeeklyOff` applies (Sundays plus 2nd/4th Saturdays). A recorded flag wins for existing rows. An application leave on a scheduled off day stays a Sandwich off day, while a plain `HD` row can retain an explicit working override. See [ADR-0004](../../../../../../docs/adr/0004-unified-weekly-off-rule.md) and [ADR-0005](../../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md). |
| Holidays                | Only active, non-optional `holiday_master` rows inside the month count. A holiday is recognised by the flag, by status `H`, or by master membership, so historical rows without the flag keep their identity.                                                                                                                                                                                                                   |
| Leave                   | `employee_attendance.leave_days` is authoritative when it is 0.5 or 1; otherwise the status falls back (`HD` = 0.5, leave codes = 1). `hasApplicationLeave` distinguishes an application-authored HD from HR's plain half day. Shared pure rules live in [leave-classification.ts](../../../../../../src/lib/leave-classification.ts).                                                                                          |
| Project rows            | `buildProjectRows` reads effective `daily_entries` (historical entries plus Work Period slices), keeps the selected month, sums duplicate dates, and re-derives all-time `actual_hours` because the stored aggregate can be stale. `qty_completed` credits `qty_done` within the month.                                                                                                                                         |
| Monthly hours           | If any project has hours, project time is preferred: each day is normal up to the configured standard, and the excess becomes overtime. Otherwise attendance statuses supply 8h/4h plus the attendance overtime column. This is worked-hours overtime, not the payable gate in [ADR-0006](../../../../../../docs/adr/0006-payable-ot-gate-coexists-with-timesheet.md).                                                          |
| Live Logged Hours       | `logged_hours` is the uncapped sum of the month's project `total_hours` from the same rows the grid renders. It is `null` only when that read fails, which the summary shows as `Unavailable` rather than zero.                                                                                                                                                                                                                 |
| Submitted Payable Hours | The latest recorded submission from [src/server/timesheets](../../../server/timesheets/README.md), shown separately from live Logged Hours. Missing (`Not submitted`), failed (`Unavailable`), and explicit zero (`0.00`) stay distinct. The monthly grid and the Excel download are unchanged and do not carry this figure.                                                                                                    |
| Project display cap     | `capProjectDays` scales each day across projects so their cells sum to at most the standard day; the excess remains in the overtime row. The grid and Excel share this helper.                                                                                                                                                                                                                                                  |
| Submission state     | The report route also attaches the lifecycle submission summary (`data.submission`: status, submitted Payable Hours, version, time) and Project Lead reviews (`data.project_work_reviews`, with `project_work_reviews_unavailable` naming a failed review read). Absence means no submitted version, not zero. |
| Shared rendering        | The grid owns no fetch and no report figures. It receives `TimesheetGridData`; both pages must keep that payload contract in sync with the data source.                                                                                                                                                                                                                                                                         |

## Presentation and traps

- The grid is a fixed reference layout: 20 normal project rows and six overtime rows, with non-working day labels spelled vertically down blue columns. Extra project rows do not appear in the grid, while the Excel builder iterates every project with month hours.
- `TimesheetGrid` filters project rows to those with month hours or a start/due date in the month. The Excel sheet skips zero-hour projects, so an assignment that only starts or ends in the month can differ between the two exports.
- Excel stores each day's hours as a fraction of a day with `hh:mm` / `[h]:mm:ss` formats, not as an hour number. The vertical labels are built by inserting newlines because this ExcelJS build drops `textRotation`.
- The Excel note always says overtime comes from attendance records, even when project-log hours supplied the overtime. The data source actually derives project-mode overtime from daily project excess.
- `fetchTimesheetMeta` adds the current month using `istDate`, so the offered month follows Asia/Kolkata near a UTC month boundary. The metadata test fixes UTC 20:00 on 31 January and expects February.
- Optional `employee_attendance`, settings, and assignment reads catch failures and degrade to empty/default data. `attendance_settings` falls back to 8h standard and 4h half day.
- `isScheduledWeeklyOff` is a thin compatibility alias; new code imports `isWeeklyOff` from `@/utils/weekly-off`. [ADR-0038](../../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) governs the Work Period source.
- Summary classification follows status first: an `HD` row counts in `half_days`, even when it carries an application leave fraction; `leave_days` counts leave-status rows by their fraction.
- The admin page defaults are applied once when metadata arrives and are validated against the returned employee/month lists; deep links that do not match fall back.

## Files

| File                                                                                                | Role                                                                |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [data-source.ts](../../../../../../src/app/reports/timesheet-report/data-source.ts)                 | Server fetches and pure day/summary/project-hour transforms         |
| [timesheet-grid.tsx](../../../../../../src/app/reports/timesheet-report/timesheet-grid.tsx)         | Shared client grid, per-day clocks, capped project rows, signatures |
| [excel-template.ts](../../../../../../src/app/reports/timesheet-report/excel-template.ts)           | Company-shaped workbook, totals, summary strip, signatures          |
| [submission-summary.tsx](../../../../../../src/app/reports/timesheet-report/submission-summary.tsx) | Live vs submitted hours summary shared with My Timesheet            |
| [review-strip.tsx](../../../../../../src/app/reports/timesheet-report/review-strip.tsx)         | Project Lead review strip beside the Employee; no pay data          |
| [page.tsx](../../../../../../src/app/reports/timesheet-report/page.tsx)                             | Admin filters, query states, deep links, export                     |
| [data-source.test.ts](../../../../../../src/app/reports/timesheet-report/data-source.test.ts)       | Day rules, summary arithmetic, metadata, project-hour edge cases    |

## Related context

- [Reports index](../README.md); canonical template sample: [docs/extras/05-shantanu_sonawane_TIMESHEET_MAY_2026.xlsx](../../../../../../docs/extras/05-shantanu_sonawane_TIMESHEET_MAY_2026.xlsx).
- Shared readers: [logged-hours.ts](../../../../../../src/lib/logged-hours.ts), [work-periods.ts](../../../../../../src/lib/work-periods.ts), [timesheet-cap.ts](../../../../../../src/lib/timesheet-cap.ts), [weekly-off.ts](../../../../../../src/utils/weekly-off.ts).
- Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
