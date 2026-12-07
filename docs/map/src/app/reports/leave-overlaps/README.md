# src/app/reports/leave-overlaps

**Scope:** the Leave Overlaps page and its pure grid logic. The report owns no API route; it reads the existing leaves endpoint at [src/app/api/leaves](../../../../../../src/app/api/leaves/route.ts).

## Purpose

Show, for one year, which employees are on pending or approved leave on the same dates. Twelve month grids make collisions visible as red `×N` day badges and outlined cells. A collision always means different employees, because one employee cannot hold two intersecting live applications.

## Entry points

- [page.tsx](../../../../../../src/app/reports/leave-overlaps/page.tsx) is the client page: access gate, year picker, refresh, legends, the capped warning, and the twelve `MonthSection` grids.
- [data-source.ts](../../../../../../src/app/reports/leave-overlaps/data-source.ts) is pure grid logic: eligibility, year clamping, employee identity, and `buildMonthGrid`. It imports only the shared weekly-off predicate, so it is safe to unit test without a database.
- [data-source.test.ts](../../../../../../src/app/reports/leave-overlaps/data-source.test.ts) pins the identity, clipping, weekly-off, and merge rules.

## Boundaries and decisions

| Area        | Contract                                                                                                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fetch       | The page loops `apiGet('/api/leaves', { from, to, status: 'live', scope: 'team', page, limit: 200 })` until a page returns `has_more === false`, a short page, or the 10-page cap. A reached cap sets `capped` and the page warns that overlaps may be missing. Older responses without `has_more` fall back to the short-page test. |
| Eligibility | `eligibleForOverlap` accepts `pending` and `approved` only. Rejected applications are never absence and never paint a cell or an overlap count.                                                                                                                                                                                      |
| Identity    | `overlapIdentity` keys a linked account by `users.employee_id` (`employee:<id>`) and a legacy unlinked account by `user:<user_id>`. There is no name matching. Two accounts for one employee collapse to one painter.                                                                                                                |
| Dates       | All math is UTC day-number arithmetic on `YYYY-MM-DD` strings. `parseDay` rejects impossible dates such as `2026-09-31` instead of letting `Date.UTC` roll them over. Ranges are inclusive and clipped to the viewed month.                                                                                                          |
| Overlap     | A day overlaps when at least two distinct identities paint it. One employee with adjacent applications still counts once, and their cells merge into one row.                                                                                                                                                                        |
| Row totals  | `total` counts painted cells after clipping, not raw application days. Reasons are trimmed, de-duplicated, and joined with `; `. A pending and an approved application on one cell render approved (defensive; the API blocks same-user intersections).                                                                              |
| Weekly off  | Headers and empty cells use the shared `isWeeklyOff` rule, so Sundays and the 2nd/4th Saturdays are tinted ([ADR-0004](../../../../../../docs/adr/0004-unified-weekly-off-rule.md)).                                                                                                                                                 |
| Access      | The page requires Reports read or the project-activities field permission (or super admin), plus Leaves read and Leaves approve. The approve requirement matches the report's audience: approvers reviewing collisions.                                                                                                              |
| Year        | `MIN_REPORT_YEAR`/`MAX_REPORT_YEAR` are 2000–2100 and `normalizeYear` truncates decimals, replaces zero/NaN with the fallback, then clamps.                                                                                                                                                                                          |

## Workarounds and traps

- The design is deliberate, not an omission: reusing `GET /api/leaves` avoids a new endpoint, a migration, and a rate-limit slot, and the pure intersect/clip/merge logic sits in `data-source.ts` ([ADR-0002](../../../../../../docs/adr/0002-leave-overlaps-client-computed-report.md)).
- Half-day flags are ignored by the grid; a half day paints the whole day. This is the report's documented scope, not a calculation bug.
- The year input only updates the query when the typed value is exactly four digits; other values commit on blur or Enter through `normalizeYear`. Clearing the field therefore does not fetch a bogus year.
- Auto-scroll runs once per selection: only when the selected year is the current year and the query has finished loading. It targets `leave-month-<0-based month>`; other years open at the top.
- The `capped` banner is the only signal that the yearly fetch stopped early. Keep the warning when changing the page constants.
- `MonthSection` renders per-month totals and reasons from the same grid, so a month that spans a leave clips the row and the total together; there is no second calculation path.
- Cell titles carry the day and the overlap count; the reason column truncates visually and exposes the full text through `title`. Rejected leaves are excluded, and the legend states that outright.

## Files

| File                                                                                        | Role                                                                                               |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [data-source.ts](../../../../../../src/app/reports/leave-overlaps/data-source.ts)           | Pure eligibility, identity, parsing, month grid, totals                                            |
| [data-source.test.ts](../../../../../../src/app/reports/leave-overlaps/data-source.test.ts) | Edge cases: shared-employee collapse, legacy users, impossible dates, clipping, merge, weekly offs |
| [page.tsx](../../../../../../src/app/reports/leave-overlaps/page.tsx)                       | Paged yearly fetch, access gate, year control, twelve grids, legends and warnings                  |

## Related context

- [ADR-0002](../../../../../../docs/adr/0002-leave-overlaps-client-computed-report.md) records the client-computed design and its rejected alternatives; [ADR-0004](../../../../../../docs/adr/0004-unified-weekly-off-rule.md) owns the weekly-off rule; [ADR-0005](../../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md) explains the leave conversions that can touch off days.
- Shared code: [weekly off](../../../../../../src/utils/weekly-off.ts), [report permissions](../../../../../../src/utils/report-permissions.ts), [leaves route](../../../../../../src/app/api/leaves/route.ts).
- Project conventions: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
