# src/app/api/ — work time

**Scope:** logged Work Periods, legacy work logs, screen and work summaries, and the user dashboard/assignment projections under `src/app/api/work-periods`, `work-logs`, `work-summary`, `screen-time`, and `users/[id]/{dashboard,activities,activity-assignments,projects}`.

These routes turn recorded time into the figures the dashboard, Timesheet, and project views show. Work Periods are the current source; JSON daily entries and base aggregate columns remain as legacy evidence.

## Entry points

| Route                                            | Source                                                                                               | Contract                                                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET/POST/PUT/DELETE /api/work-periods`          | [work-periods/route.ts](../../../../../src/app/api/work-periods/route.ts)                            | Paged dashboard history, weekly reads, self/manager writes, and legacy-entry edit and deletion.        |
| `GET/POST/PUT/DELETE /api/work-logs`             | [work-logs/route.js](../../../../../src/app/api/work-logs/route.js)                                  | Free-text user work log. Own reads always; others need `work_logs:read`; writes are ownership-checked. |
| `GET /api/work-summary`                          | [work-summary/route.js](../../../../../src/app/api/work-summary/route.js)                            | `user_daily_summary` rows and aggregate daily stats.                                                   |
| `GET /api/screen-time`                           | [screen-time/route.js](../../../../../src/app/api/screen-time/route.js)                              | `user_screen_time`, top pages, interaction counts, and averages.                                       |
| `GET /api/users/[id]/dashboard`                  | [dashboard/route.js](../../../../../src/app/api/users/[id]/dashboard/route.js)                       | Assignment counts, deadlines, overdue rows, active projects, recent updates, and workload.             |
| `GET/POST/PUT/DELETE /api/users/[id]/activities` | [activities/route.js](../../../../../src/app/api/users/[id]/activities/route.js)                     | Assignment list and legacy assignment mutations with `activity_updates` audit rows.                    |
| `GET/POST /api/users/[id]/activity-assignments`  | [activity-assignments/route.js](../../../../../src/app/api/users/[id]/activity-assignments/route.js) | Read-only Logged Hours projection plus an OT approval-ticket request.                                  |
| `GET /api/users/[id]/projects`                   | [projects/route.js](../../../../../src/app/api/users/[id]/projects/route.js)                         | Projects and activities for one user, shaped by project rights.                                        |

## Work Period contract

GET requires a session but no `work-periods:read` grant. Scope rules come from query shape:

- No `projectId` or `userId`: the signed-in user's dashboard week.
- `userId`: manager history, allowed only for super admins or `role.code === 'admin'`.
- `projectId`: manager entry view, allowed only when project rights include `project_activity.edit`.
- `from` and `to`: one inclusive dashboard range; cannot combine with `week` or `projectId`.
- `history=1`: dashboard history with bounded pages, optional inclusive dates, search, status, and sort. Totals cover every match. This mode cannot combine with `week` or `projectId`. A missing Employee link permits historical Daily Activity Entry reads, edits, and deletes, but not Work Period logging, editing, or deletion.

Weeks are IST calendar weeks and must start on Monday. A missing Employee link returns `canLog: false` with an empty week, not an error. Rows include full start/end, duration, `editable`, and `deletable`. Weekly mode adds `weekSeconds` and `weekQuantity`; a period keeps one identity across midnight and is clipped only for the week totals. Quantity is credited once on `dateCompleted`.

Own current-team Work Periods are editable regardless of date when the caller still has an active Employee link; a legacy row exposes edit and delete when the server returns the owner's entry revision. `deletable` is independent of the day. A Work Period still requires the row to be the caller's, on their current team, on an active Project, with a live Employee link, and not an admin viewing someone else. A legacy Daily Activity Entry requires ownership, current-team access, an active Project, and a matching revision, but not an Employee link, for either an edit or a delete.

POST, PUT, and DELETE resolve the target project through [src/lib/project-rights/server.ts](../../../../../src/lib/project-rights/server.ts). Manager scope needs `project_activity.edit`; self scope needs current `project_team` membership. Self Work Period writes also require a live Employee link. Self-service can record or correct past or current IST dates; a future Work Date, future end time, or end at or before Start remains rejected. Older work is no longer a manager-only correction.

The actual write logic lives in [src/server/work-periods/commands.ts](../../../../../src/server/work-periods/commands.ts), not the route. Mutations return `{ success, data: { id }, affected_rows: 1 }` or a `WorkPeriodCommandError` status/code.

`kind: 'legacy'` PUT and DELETE edit or remove one entry from a JSON daily-entry array. Both require the assignment id, zero-based index, and a SHA-256 revision token of the full array; a changed array returns `409 WORK_PERIOD_WRITE_FAILED` (`The Daily Activity Entry changed. Refresh the list and try again.`). PUT also requires a valid non-future IST date, non-negative finite hours and quantity, and optional remarks; it rewrites only those fields, preserves unknown entry fields, and returns the assignment id. The caller must own the row and belong to the current Project Team; an Employee link is not required. Manager scope is rejected. Any failure writes nothing.

[ADR-0038](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) owns Timesheet sourcing. [ADR-0010](../../../../../docs/adr/0010-hours-logged-pay-basis.md) owns the logged-hours pay basis.

## Logged Hours projections

Three read paths decode the same assignment evidence:

- `users/[id]/activities` returns assignments with `daily_entries`, `legacy_daily_entries`, and effective `actual_hours`.
- `users/[id]/activity-assignments` adds project context, stats, empty projects, document counts, and `lastActivityLoggedAt`.
- `users/[id]/dashboard` groups effective hours by status and priority and decodes deadline rows.

`effectiveLoggedHours` in [src/lib/logged-hours.ts](../../../../../src/lib/logged-hours.ts) gives Work Period entries precedence. If a view has a Work Period projection, that projection wins. Legacy-only rows keep their stored aggregate. Malformed JSON on one side must not hide valid data on the other.

`lastActivityLoggedAt` comes only from `user_activity_logs` rows with `resource_type = 'project_activity_save'` and a successful create/update. Assignment `updated_at` moves on manager edits and must not seed this timer. A failed evidence read fails the request rather than reporting "never saved".

A legacy entry revision is exposed only for the caller's own rows with nonempty legacy history on an active project where the caller is on the current team. It gates both the edit and the delete. Admins viewing another user never receive it.

`activity-assignments` POST is not an assignment write. It files an OT approval support ticket for the project manager. It requires self or super admin, project membership for actor and target, an existing normalized assignment, and positive `ot_hours`. It probes the ticket category enum to pick a compatible value.

`activity-assignments` exposes no PUT, PATCH, or DELETE. [Its tests](../../../../../src/app/api/users/[id]/activity-assignments/route.test.ts) assert that absence. Assignment edits belong to `users/[id]/activities` or the Work Period commands.

## Access boundaries

`work-logs`, `work-summary`, and `screen-time` use `users:read` for the admin view and force ordinary callers to their own rows. `work-logs` additionally allows `work_logs:read` for viewing others.

`users/[id]/dashboard` allows self always and others with super admin or `users:read`. `users/[id]/activities` allows self always and others with `activities:read` or `users:read`; POST/PUT/DELETE need `activities:assign`, `activities:update`, or `activities:delete`. `users/[id]/activity-assignments` allows self or super admin/admin role only.

`users/[id]/projects` allows self or super admin, then runs every project through `resolveProjectRights` and `filterProjectForRights`. Projects the actor cannot open are dropped, `project_team` is removed, and protected commercial columns are omitted. A project reached only through an assignment but absent from the team list is dropped.

## Workarounds and traps

Work Period routes call `getCurrentUser`, not `ensurePermission`. Authorization is project-scoped, and a coarse permission gate would block ordinary team members. Do not add `work_logs:read`-style checks here.

`work-periods` validates query and body shapes with Zod schemas in [src/server/work-periods/validation.ts](../../../../../src/server/work-periods/validation.ts). A malformed query must fail before opening the database; the tests assert this order.

`users/[id]/activities` POST writes to `user_activity_assignments`; GET and both project views read `logged_activity_assignments`. Treat the latter as a projection with its own column set. `work_period_entries` null means no Work Period projection; an empty array is a projection with zero entries.

`users/[id]/projects` falls back through three activity sources: the Logged Hours projection, `project_activities`, then `team_members` JSON. A stale source can still return rows if the earlier query is empty.

`work-logs` hard-deletes rows. Soft delete is not used here. `screen-time` and `work-summary` accept a `limit` but do not cap it; callers control the read size.

## Proof

[Work Period route tests](../../../../../src/app/api/work-periods/route.test.ts) cover auth, cross-account denial, manager edit rights, week boundaries, editable/deletable rules, inclusive ranges, malformed queries, command errors, and legacy edit and deletion. [Dashboard tests](../../../../../src/app/api/users/[id]/dashboard/route.test.ts), [activities tests](../../../../../src/app/api/users/[id]/activities/route.test.ts), [projects tests](../../../../../src/app/api/users/[id]/projects/route.test.ts), and [activity-assignment tests](../../../../../src/app/api/users/[id]/activity-assignments/route.test.ts) cover effective-hours precedence and access.

## Related context

- [Activity](activity.md) owns activity master data and activity logs.
- [Attendance](attendance.md) owns punch and attendance summaries.
- [Projects map](projects/README.md) and [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) own project membership and rights.
- [Identity](identity.md) owns `me/timesheet`, the self-service sibling.
- [Existing verification coverage](../../../../agents/verification-map.md) locates runtime proof.
