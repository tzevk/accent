# src/app/reports/attendance-report

**Scope:** the Attendance Report page, its client-only presentation helpers, its server data source, and its fixtures. The HTTP route lives in [src/app/api/reports/attendance-report](../../../../../../src/app/api/reports/attendance-report/route.ts).

## Purpose

Render one month as a matrix: every Payroll employee is a row, every day is a column. Each cell carries two independent facts that are never derived from each other: canonical Logged Hours, and the day's First Punch / Last Punch.

## Entry points

- [page.tsx](../../../../../../src/app/reports/attendance-report/page.tsx) is the client page. It probes `/api/reports/attendance-report` for metadata, then fetches the selected month. It gates on report read permission, reports field permission, or super-admin.
- [data-source.ts](../../../../../../src/app/reports/attendance-report/data-source.ts) is server-only. It reads the employee directory, punches, authored attendance statuses, holidays, and Logged Hours, then builds `ArData`.
- [cell-status.ts](../../../../../../src/app/reports/attendance-report/cell-status.ts) is the pure cell decision: badge, Logged Hours, In/Out labels, weekly-off/holiday muting.
- [unmapped-codes.ts](../../../../../../src/app/reports/attendance-report/unmapped-codes.ts) groups device punches whose code resolved to no employee.

## Boundaries and decisions

| Area               | Contract                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roster             | [data-source.ts](../../../../../../src/app/reports/attendance-report/data-source.ts) fetches the whole `employees` table, then lets `selectPayrollRoster` filter. It passes `REPORT_WORKPLACE` and `excludeExited: true`. Filtered employees are reported through `RosterDisclosure`, not silently dropped.                                                                           |
| Hours              | `hoursByDateForMonth` from `@/lib/logged-hours`, attribution resolved by `resolveLoggedHoursAttribution`; only `kind === 'employee'` rows enter a roster member's cell, so External Team Member Logged Hours are excluded from Employee attendance. The report never re-parses daily entries. See [ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md) and ADR-0042. |
| Punch spans        | `computeDayPunchSpans` from `@/lib/time-present` owns merging, first/last punch, and the computable flag. `cellEndpointsFromSpan` only projects that decision. See [ADR-0015](../../../../../../docs/adr/0015-two-punch-span-implementations.md).                                                                                                                                     |
| Attribution        | A punch belongs to `attendance_logs.employee_id` stamped at ingest. `employee_code` is display metadata only.                                                                                                                                                                                                                                                                         |
| Punch fetch window | One padded day on each side of the month feeds the merge walk. Rendering, stats, devices, and shipped punches stay month-scoped.                                                                                                                                                                                                                                                      |
| Authored status    | `employee_attendance.status` is a claim, not a measurement. No row means "nothing authored"; an unknown code resolves to no badge, never Present.                                                                                                                                                                                                                                     |
| Holidays           | Only active, non-optional `holiday_master` rows count as non-working. An optional holiday is a working day. Weekly-off logic comes from `isWeeklyOff` ([ADR-0004](../../../../../../docs/adr/0004-unified-weekly-off-rule.md)).                                                                                                                                                       |
| Workplace          | [workplace.ts](../../../../../../src/app/reports/attendance-report/workplace.ts) is a constant-only module read by both server and client. Keep it dependency-free or mysql2 enters the browser bundle.                                                                                                                                                                               |

## Presentation and local rules

- [page.tsx](../../../../../../src/app/reports/attendance-report/page.tsx) uses `resolveAttendanceCell` for every cell. Muting is data-driven: a weekend or holiday with logged hours or punches renders as a working day ([ADR-0029](../../../../../../docs/adr/0029-attendance-report-in-out-first-last-punch.md)).
- [scroll-to-today.ts](../../../../../../src/app/reports/attendance-report/scroll-to-today.ts) returns both the today date and the scroll offset. The page opens once per month on today's column and marks it with sky, a text label, `aria-current`, and a bar.
- [CellPunchModal.tsx](../../../../../../src/app/reports/attendance-report/CellPunchModal.tsx) is the drill-down. It never fetches and never moves a grid figure; it filters the raw punches passed for the cell and links to `/employees/attendance`.
- [InOutNote.tsx](../../../../../../src/app/reports/attendance-report/InOutNote.tsx) interpolates `MAX_MERGED_SPAN_HOURS`, so the explanatory sentence cannot drift from the calculator.
- [UnmappedCodesStrip.tsx](../../../../../../src/app/reports/attendance-report/UnmappedCodesStrip.tsx) is presentation only. [plural-noun.ts](../../../../../../src/app/reports/attendance-report/plural-noun.ts) holds the shared singular/plural rule.

## Workarounds and traps

- MariaDB rejects `DATE_ADD` with string parameters in prepared statements; the month bounds are half-open strings instead.
- `attendance_logs` may not exist before migrations. `fetchAttendanceMeta` treats only MySQL `ER_NO_SUCH_TABLE` / errno 1146 as "no data"; every other error surfaces so the page offers Retry.
- `employee_attendance` has no `isDelete`; duplicates resolve by `ORDER BY id`, last row wins.
- A lone punch is not a span: the cell shows In and an em dash, and `outIsSecondEndpoint` distinguishes the dash from a real Out. Do not test the dash text.
- A merged cross-midnight punch is consumed: the earlier day shows the next day's clock, and the later day shows no endpoints of its own while still counting the punch.
- `mock-data.ts` deliberately mirrors `buildStats` rather than importing it, because the module must not pull `@/utils/database` into its bundle. [mock-data.test.ts](../../../../../../src/app/reports/attendance-report/mock-data.test.ts) pins the mirror.
- The fixture builder requires `YYYY-MM`; dates outside the declared month are ignored.

## Files

| File                                                                                                                                                                               | Role                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [CellPunchModal.tsx](../../../../../../src/app/reports/attendance-report/CellPunchModal.tsx)                                                                                       | Accessible cell trigger and per-day raw punch modal                                 |
| [InOutNote.tsx](../../../../../../src/app/reports/attendance-report/InOutNote.tsx)                                                                                                 | Plain-language punch-span caveats                                                   |
| [UnmappedCodesStrip.tsx](../../../../../../src/app/reports/attendance-report/UnmappedCodesStrip.tsx)                                                                               | Amber unmapped-code summary                                                         |
| [cell-status.ts](../../../../../../src/app/reports/attendance-report/cell-status.ts) / [test](../../../../../../src/app/reports/attendance-report/cell-status.test.ts)             | Pure cell decision and its edge cases                                               |
| [data-source.ts](../../../../../../src/app/reports/attendance-report/data-source.ts) / [test](../../../../../../src/app/reports/attendance-report/data-source.test.ts)             | Server fetch plus pure stats/endpoint transforms; test pins external-hour exclusion |
| [mock-data.ts](../../../../../../src/app/reports/attendance-report/mock-data.ts) / [test](../../../../../../src/app/reports/attendance-report/mock-data.test.ts)                   | Full-month fixture and envelope previews                                            |
| [page.tsx](../../../../../../src/app/reports/attendance-report/page.tsx)                                                                                                           | Matrix page, query states, export-free drill-down                                   |
| [plural-noun.ts](../../../../../../src/app/reports/attendance-report/plural-noun.ts)                                                                                               | Shared count grammar                                                                |
| [scroll-to-today.ts](../../../../../../src/app/reports/attendance-report/scroll-to-today.ts) / [test](../../../../../../src/app/reports/attendance-report/scroll-to-today.test.ts) | Today column and opening scroll                                                     |
| [unmapped-codes.ts](../../../../../../src/app/reports/attendance-report/unmapped-codes.ts)                                                                                         | Unmapped punch aggregation                                                          |
| [workplace.ts](../../../../../../src/app/reports/attendance-report/workplace.ts)                                                                                                   | The one covered workplace                                                           |

## Related context

- [Payroll roster and disclosure](../../../../../../src/lib/payroll-roster.ts), [time presence](../../../../../../src/lib/time-present.ts), [logged hours](../../../../../../src/lib/logged-hours.ts), [punch directions](../../../../../../src/lib/punch.ts).
- Canonical rules: [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
