# Work Periods and historical `daily_entries` — Data Model Reference

> Domain reference for [#468](https://github.com/tzevk/accent/issues/468) and
> [ADR-0038](../adr/0038-timesheets-use-recorded-work-periods.md). The legacy
> `daily_entries` behavior was last verified 2026-12-08. The Work Period rules
> below follow ADR-0038 as amended for backdated self-service and editable
> historical entries. Part of the
> [documentation index](../README.md).

## Two kinds of evidence, one effective read

| Record                                | Authoritative facts                                                                          | Identity and editing                                                                                                                                          | Daily reporting                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Work Period**                       | Real Start and End, Employee, Project Activity assignment, quantity, Date Completed, remarks | One canonical `work_periods` row per continuous interval; duration is derived                                                                                 | Split at IST midnight; the same period can contribute to several dates, weeks, or months |
| **Daily Activity Entry** (historical) | A recorded date and duration, with optional quantity and remarks                             | An item in the assignment's legacy `daily_entries` JSON; it has no clock endpoints. Its owner edits or deletes it on the current team with the entry revision | Stays on its recorded date with its recorded duration                                    |

A Work Period is not a duration-only Daily Activity Entry, an estimate, an
Attendance Record, a Work Session, or approval of Payable Hours. Several Work
Periods may reference the same Project Activity assignment. Editing or deleting
one changes only that period.

### Canonical storage: `work_periods`

| Column           | Type                                            | Meaning                                                       |
| ---------------- | ----------------------------------------------- | ------------------------------------------------------------- |
| `id`             | `varchar(36)`                                   | Stable Work Period identity                                   |
| `assignment_id`  | FK → `user_activity_assignments.id`, `RESTRICT` | Project Activity assignment; remains separate from the period |
| `employee_id`    | `INT` FK → `employees.id`, `RESTRICT`           | Employee who worked the period                                |
| `start_ms`       | `BIGINT`                                        | Authoritative start instant, stored as epoch milliseconds     |
| `end_ms`         | `BIGINT`                                        | Authoritative end instant, stored as epoch milliseconds       |
| `date_completed` | `DATE`                                          | Date that receives the period's quantity once                 |
| `quantity`       | `DECIMAL(10,2)`                                 | Completed quantity attached to the period                     |
| `remarks`        | `TEXT`                                          | Remarks attached to the period                                |

The API exposes Start and End as explicit IST local strings
(`YYYY-MM-DDTHH:mm`). Parsing and formatting use `Asia/Kolkata`, never the
browser, server, or database default zone. Duration is
`(end_ms - start_ms) / 1000`; users do not enter an hours total.

### Projection and view

`user_activity_assignments.work_period_entries` is a separate, transactionally
maintained projection of daily Work Period attribution. It is not a second
independently editable copy of a Work Period.

The read-only `logged_activity_assignments` view exposes all existing assignment
columns and the shared effective entries as `daily_entries`. Until the
projection exists, legacy `daily_entries` remain unchanged; no endpoints or
Employee links are inferred or backfilled.

## Effective daily attribution

The shared read combines two sources exactly once:

1. Historical Daily Activity Entries contribute their stored date, hours,
   quantity, and remarks.
2. Each Work Period is split at every IST midnight, including month boundaries.
   Each slice carries only the elapsed hours belonging to that date.

Quantity and remarks belong to the underlying Work Period. Quantity is credited
once, on Date Completed, which defaults to the period's IST end date and retains
the no-future-date rule. A Date Completed in another week attributes quantity
there without adding time to that week. Derived slices must never be presented
as independently editable legacy entries.

For example, Monday `2026-11-23T22:00` to Tuesday `2026-11-24T02:00` is one Work
Period with two effective entries: two hours on each date. A Sunday-to-Monday
period appears in both weekly views with the same identity and original
endpoints, but each week counts only its own elapsed share.

## Work Period API and writes

`/api/work-periods` is the canonical write surface:

| Method                                 | Scope                                                            | Contract                                                                                                                                                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`                                  | Self, Live Monitoring admin, or Project manager                  | `?week=YYYY-MM-DD` selects a Monday–Sunday week. Admins and super admins can use `userId` to view another User Account’s Work Periods, read-only. Project manager reads use `projectId` and require Project edit permission.                      |
| `POST`                                 | Self, or manager with `manager: true`                            | Self selects Project, Discipline, Activity, and Sub-activity; manager selects `projectId` and `assignmentId`. Both supply Start, End, quantity, Date Completed, and remarks.                                                                      |
| `PUT` / `DELETE`                       | Self for an eligible own period, or manager with `manager: true` | The manager targets `{ id, projectId, ...periodFields }` in the authorized Project scope.                                                                                                                                                         |
| `PUT` / `DELETE` with `kind: 'legacy'` | Self only; the owner on the current Project Team                 | Targets `{ kind: 'legacy', manager: false, projectId, assignmentId, entryIndex, revision }`. `PUT` also sends `date`, `hours`, `qty_done`, and optional `remarks`; it rewrites only those fields and never adds times. Manager scope is rejected. |

Successful mutations return `{ success: true, data: { id }, affected_rows: 1 }`.
A legacy edit returns the Project Activity assignment id.
Reads return `{ success: true, data: { canLog, today, weekStart, periods } }`.
Dashboard reads also return `readOnly: true` when an admin views another User
Account. These responses disable logging and editing.
`periods` contains Work Period rows with assignment labels, explicit IST
endpoints, duration, weekly hours and quantity, and editability.

`src/lib/work-periods.ts` owns the shared pure rules for exact IST parsing and
formatting, Monday week starts, daily attribution, and week-second intersections.

### Validation and concurrency

- Canonical writes require a direct User Account link to an existing,
  non-deleted Employee and validate Project membership and the Activity catalog
  selection on the server.
- Require both explicit endpoints, a positive interval, and an End that is not
  in the future. Reject malformed or impossible calendar dates. An earlier clock
  time is not an implicit next-day End. Activity status is not a completion
  requirement.
- **No sub-activity** is valid only when the selected Activity has no children.
- Compare half-open intervals `[Start, End)` across all of the Employee's Work
  Periods and Projects, excluding the period being corrected. Touching endpoints
  are allowed; historical duration-only entries do not participate.
- Legacy edits require the caller's own assignment on an active Project, current
  Project Team membership, a valid non-future IST date, and non-negative finite
  `hours` and `qty_done`. No Employee link is required. Cross-owner, non-team,
  and manager attempts are refused before any write. A revision that does not
  match the full `daily_entries` array returns
  `409 WORK_PERIOD_WRITE_FAILED` with
  `The Daily Activity Entry changed. Refresh the list and try again.` and
  writes nothing. Unknown entry fields are preserved.
- Lock the Employee row first, then check overlap and perform every canonical
  mutation in the same transaction. This applies to self-service and manager
  writes, so two concurrent saves cannot both pass. A legacy edit locks the
  addressed assignment row instead and checks the revision inside its own
  transaction.

### Self-service access

Employees can add and edit their own Work Periods for past or current IST dates.
Their User Account must link to an Employee, and they must belong to the current
Project Team. The same ownership and team rules apply to deletion.

Historical Daily Activity Entries have no recorded times. Their owner can edit
or delete them while on the current Project Team, even without an Employee link.
A legacy edit changes only the recorded date, hours, quantity, and remarks; it
never invents Start or End. If the entries changed since the list loaded, refresh
before editing or deleting: a stale revision returns
`409 WORK_PERIOD_WRITE_FAILED` with the same refresh message.

### Entering a Work Period

In **My Project Activities**, select **Add** and fill the inline row. Choose
**Work Date (IST)**, then set **Start Period** and **End Period**. New entries
use the selected date for both times. The date defaults to today.

Accent only accepts finished Work Periods. When work ends today, choose an end
time no later than the current time in IST. Editing the work date shifts both
endpoints together, preserving the date difference for an overnight period.
**Activity Description** is required when employees add or edit a Work Period.
**Quantity** is optional.
Accent calculates **Manhours** from the saved times. **Default MH** shows the
catalog default, not the assignment's planned hours. Historical duration-only
rows have no start or end times; editing one exposes **Entry Date (IST)**,
Hours, Quantity, and Remarks and never adds times.
Hover over a column heading or focus it with the keyboard for a short explanation.

### Activity history and date filters

**My Project Activities** opens on the current IST month, with **Month**
already filled and no custom **From** or **To** fields. It sorts by **Date
Completed**, newest first. Selecting a column heading re-sorts by that column;
a third click on the same heading returns the default order. Scroll down or
select **Load more** for more entries. Search, status filters, and totals
apply to all matching entries, including unloaded rows.

Choosing another **Month** limits the table to that month. The single date
quick action reads **All time** while **Month** is filled; it clears the
month. When **Month** is empty, the same action reads **This month** and
returns to the current IST month. Either way, the action changes only the
date selection and preserves Search, Status, and sort.

A selected month still uses inclusive bounds: the dashboard derives the
month's first and last IST dates and sends them as the history API's `from`
and `to` parameters. Removing the custom **From**/**To** UI fields does not
remove those API bounds. With a month selected, totals count only hours
worked inside the inclusive month; **All time** removes the date
restriction. A Work Period also appears when its quantity counts toward a
date in the selected range, even when none of its hours do. Historical Daily
Activity Entries appear on their recorded dates.

Assignments without recorded work do not appear as rows. Their Projects
remain available in **Add**.

### Day-off markers

When the table is ordered newest-first by **Date Completed**, My Project
Activities (`src/components/ProjectActivityAssignments.jsx`) also shows
read-only day-off rows. Each marker is one centered row with no Project,
activity, or action content, and it cannot be edited or added to.
Saturday, Sunday, and named holiday rows use distinct tints and keep their
text labels.

- **Weekly offs.** Sundays and the 2nd and 4th Saturdays of the month follow
  the shared company rule in `src/utils/weekly-off.ts`
  ([ADR-0004](../adr/0004-unified-weekly-off-rule.md)). The row is labelled
  with the weekday word and date (`Sunday · 06 Dec 2026`). The 1st, 3rd, and
  5th Saturdays are working days and get no weekly-off marker; a
  `holiday_master` entry on one still gets its holiday row.
- **Holidays.** Active, non-optional `holiday_master` dates get a row labelled
  with the holiday name and date. They come from `GET /api/holiday-calendar`
  (`src/app/api/holiday-calendar/route.ts`), which requires only an
  authenticated session and returns
  `{ success: true, data: [{ date: 'YYYY-MM-DD', name }] }`. Optional holidays
  are working days and get no marker. A holiday that falls on a weekly off
  keeps the weekday label.
- **Generation span.** With loaded rows, markers fill only the gaps between
  the newest and oldest loaded **Date Completed** values. No marker appears
  above the newest row or below the oldest, and the span extends as older pages
  load. A chosen **Month** clamps the span to its inclusive first-to-last-day
  bounds. With no loaded rows, a selected month supplies the span; otherwise
  the current IST month is used. Nothing is marked after today.
- **Recorded work wins.** A date that a Work Period's `[Start, End)` interval
  touches in IST, or that a historical Daily Activity Entry records, gets no
  marker. That includes the second date of an overnight Work Period. Recorded
  work on a scheduled day off makes that date a working date in this table.
- **Filters hide markers.** Typing in **Search** or choosing a **Status** other
  than **All** hides every marker. Markers are presentational only: they never
  change totals, row counts, pagination, or search results, and the Work Period
  and legacy edit rules above are unchanged.

### Manager corrections and protected Project saves

A manager with the existing Project edit permission can add, correct, and remove
older Work Periods in the Project editor. Endpoint, future-time, catalog, and
overlap validation still apply.

General Project saves must not replace or delete Work Periods or overwrite their
projection, including saves from stale assignment snapshots. Work Period
corrections use their own API. The `RESTRICT` foreign keys also prevent generic
assignment or Employee deletion from silently removing canonical periods.
The assignment endpoint reports a conflict when recorded Work Periods prevent
deletion or an assignee change. Keep the original assignment for the recorded
work and create a separate assignment for the new assignee.

## Read paths

| Consumer                                  | Source                                             | Meaning                                                                                                                                                    |
| ----------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **My Project Activities**                 | `/api/work-periods?history=1`                      | Paged Work Periods and historical duration-only entries without guessed Start or End; the owner's legacy rows carry the entry revision for edit and delete |
| **My Project Activities day-off markers** | `GET /api/holiday-calendar`                        | Active, non-optional `holiday_master` dates and names for read-only marker rows; weekly offs come from `src/utils/weekly-off.ts`                           |
| **Activity assignments GET**              | Effective `daily_entries`                          | When merged for the reminder, raw historical JSON is returned separately as `legacy_daily_entries`; derived entries are never rendered as legacy           |
| **Dashboard reminder**                    | Effective entry dated today in IST                 | A successful self-service Work Period save counts as activity evidence                                                                                     |
| **My Timesheet**                          | Shared effective daily attribution                 | Credits overnight and month-crossing time to the dates worked                                                                                              |
| **Timesheet submission**                  | Shared effective daily attribution                 | `POST /api/me/timesheet` freezes the month's entries and hours; a failed or malformed read blocks instead of becoming zero                                 |
| **Admin Timesheet and Excel export**      | Same effective attribution                         | Matching daily, monthly, normal, and overtime totals                                                                                                       |
| **Employee and Project activity reports** | `logged_activity_assignments` / shared attribution | Mixed legacy and Work Period data without double counting                                                                                                  |

Most server-side report readers continue to decode effective entries through
`src/lib/logged-hours.ts` (ADR-0010): `parseDailyEntries` for hours and
`parseDailyEntryRecords` when quantity or remarks are also needed. Add a reader
there rather than parsing JSON again.

### Two-hour activity log reminder

The assignments API returns `data.lastActivityLoggedAt` from authenticated
self-service save markers in `user_activity_logs`
(`resource_type='project_activity_save'`, successful create/update, actor
matching the requested user). A successful self-service Work Period save or
legacy Daily Activity Entry edit counts as activity evidence. Failed writes,
rejected overlaps, stale revisions, deletions, and manager saves on another
Employee's behalf do not reset the Employee's reminder.

Assignment `updated_at` is never used as a substitute. Old history without a
marker remains unknown and receives first-visit grace. The existing per-user/day
baseline, dismissal snooze, in-memory fallback, load-failure silence, and
missing-daily-entry reminder priority are unchanged.

## Legacy lock semantics

`isLocked` belongs to historical Daily Activity Entries. The Project editor set
it when adding an entry, the assignments API preserved unknown fields during
normalization, and My Activities treated an entry as locked when the flag was
true or its date was before today.

It is not an authorization gate. It does not control Work Period eligibility,
and it must not block an owner's legacy edit or delete: both use ownership, an
active Project, current Project Team membership, and the entry revision. Owners
can edit their Work Periods on Projects where they still belong to the team.
Authorized managers can also make corrections.

## Legacy aggregate drift

The parent assignment's `qty_completed` and `actual_hours` columns can drift
from the sum of legacy `daily_entries`; see
[ACTIVITY_NORMALIZATION.md](./ACTIVITY_NORMALIZATION.md) §1. Effective Logged
Hours readers must not let a stale aggregate mask newly logged Work Period time.
Project estimate fields remain separate planned-effort inputs and are never
populated from elapsed time.

Attendance status and overtime remain separate inputs. Current payroll continues
to follow ADR-0010, and correcting a Work Period does not reprice a recorded
Payroll Slip.
