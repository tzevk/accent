# src/server/work-periods

**Scope:** Work Period commands, legacy Daily Activity Entry edits, persistence, dashboard history, request validation, and deletion archive.

A Work Period records one Project Activity interval with start and end epoch milliseconds. `work_periods` is authoritative. `user_activity_assignments.work_period_entries` is a derived projection. Historical `daily_entries` remain separate legacy records.

## Entry points

| File                                                                            | Responsibility                                                                                        |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [commands.ts](../../../../../src/server/work-periods/commands.ts)               | Create, update, and delete commands for Work Periods and legacy entries; assignment and project rules |
| [store.ts](../../../../../src/server/work-periods/store.ts)                     | Caller-owned persistence, Employee lock, overlap check, projections                                   |
| [history.ts](../../../../../src/server/work-periods/history.ts)                 | Bounded dashboard pages and full-selection totals across Work Periods and Daily Activity Entries      |
| [validation.ts](../../../../../src/server/work-periods/validation.ts)           | Zod schemas and `WorkPeriodCommandError` codes                                                        |
| [deleted-entries.ts](../../../../../src/server/work-periods/deleted-entries.ts) | Retains a deleted entry in `deleted_project_activity_entries`                                         |
| [commands.test.ts](../../../../../src/server/work-periods/commands.test.ts)     | Unit proof of date policy, legacy edit validation, manager attribution, and archive behavior          |

The HTTP caller is `src/app/api/work-periods/route.ts`. It authenticates, checks Project access and edit policy, prepares parsed request fields, then calls a command. The route opens the connection; the command opens the transaction.

## Transaction ownership

- `commands.ts` owns the command transaction. It sets `READ COMMITTED` on the connection, begins, commits once, and rolls back on failure.
- `store.ts` is caller-owned. It never begins, commits, or rolls back.
- `lockWorkPeriodEmployee` locks `employees.id ... FOR UPDATE`. That row is the per-Employee mutex across all Projects.
- `assertNoWorkPeriodOverlap` calls the same lock, then checks the half-open interval `[startMs, endMs)` with `start_ms < endMs AND end_ms > startMs`.
- Locking one Employee row serializes writes. READ COMMITTED then sees the last committed save without locking the Work Period index range.
- `refreshWorkPeriodEntries` locks the assignment row and rebuilds the derived JSON in the same transaction.
- A failed rollback is ignored so it cannot mask the original command failure.

## Command workflow

Create validates the actor's Employee link, Project access, and assignment. A self save can target a past or current IST date and needs current Project Team membership. A manager save uses the assignment's linked active Employee.

Update and delete locate the period before the transaction, then re-read it under the Employee lock. Corrections keep the period's recorded Employee and assignment. A manager correction cannot adopt a different Employee from a changed assignment. A self update or canonical delete still requires the caller's active Employee link to match the Work Period's recorded Employee, plus current Project Team membership; the date no longer limits self-service corrections.

Every create, update, and delete rebuilds the assignment projection. A self save also writes `user_activity_logs` evidence. A manager save does not.

Delete first archives the original entry, then deletes the canonical period, then rebuilds the projection.

A legacy edit and delete lock the addressed assignment row and accept only the caller's own assignment on the Project. Both compare the SHA-256 revision of the full `daily_entries` array; a mismatch fails with `409 WORK_PERIOD_WRITE_FAILED`. The edit rewrites only the selected entry's date, hours, quantity, and remarks, preserves unknown entry fields and the recorded Employee attribution, keeps the parent hours and quantity aggregates aligned, rebuilds the assignment projection, and writes self-save evidence. It requires no Employee link. An edit writes no archive row; a legacy delete still archives the original before removing it.

## Date and quantity policy

- IST (`Asia/Kolkata`) decides calendar dates.
- An owner on the current Project Team can create and edit canonical Work Periods on past or current IST dates. The User Account must link to an active Employee; the link supplies canonical attribution.
- End must be after Start and must not be in the future.
- Date Completed defaults to the period end date. It cannot be in the future.
- Quantity defaults to 0 and must be a non-negative finite number.
- Overnight periods stay one row. `workPeriodDailyEntries` credits elapsed time to each covered date.
- A week read includes quantity-only rows whose Date Completed is in that IST week.
- Self service can delete an older period while it remains on the team and linked; the archive preserves it. Historical Daily Activity Entries can be edited or deleted by their owner with the entry revision, even without an Employee link. A legacy edit changes only the recorded date, hours, quantity, and remarks; it never invents Start or End times.

These rules follow [ADR-0038](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md).

## Assignment and Project rules

- Self service selects Discipline, Activity, and optional Sub-activity from the catalog. Sub-activity is required when the Activity has children.
- Matching prefers stable `catalog_activity_id` identity, then accepts a unique plain legacy label. A combined legacy label is recognized only when it is exactly `Activity - Sub` for a matching nonempty Sub-activity, the Discipline is compatible, catalog IDs do not conflict, and an unambiguous `findBlobActivity` match has the same Project activity UUID.
- Reuse backfills missing Discipline and catalog identity on the assignment row through the existing update; a legacy assignment retains its display name.
- A self save reuses or creates a `user_activity_assignments` row and mirrors the selected activity into the Project's `project_activities_list` JSON. Syncing preserves an existing split project `activity_name` rather than replacing it with the legacy assignment label.
- A manager save uses an existing assignment. A blank assignment Employee is filled only after the save passes lock and link checks.
- Project Team membership gates access. Manager rights are checked by the route before the command.

## Projection and archive

`refreshWorkPeriodEntries` reads every period for the assignment and rebuilds date buckets. It rounds hours to six decimals and quantity to two. No rows produces a `NULL` projection. Legacy `daily_entries` is untouched.

Deleted entries go to `deleted_project_activity_entries` with kind `work_period` or `legacy_daily_entry`, original identifiers, actor, and JSON payload. Legacy daily-entry edits and deletes use a SHA-256 revision of the full entries array as the concurrency token. Both check ownership and current Project Team membership but not an Employee link. An edit preserves unknown fields and leaves the delete archive untouched.

## Schema boundary

This folder has no Drizzle schema file. It queries `work_periods`, `user_activity_assignments`, `projects`, and `employees` with raw SQL through Drizzle's `execute`. The migration-authored schema is canonical.

## Related context and proof

- [Timesheets use recorded Work Periods](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)
- [Work Period command tests](../../../../../src/server/work-periods/commands.test.ts) prove backdated self-service saves and corrections, future and endpoint validation, manager attribution, archive writes, and legacy edit validation with stale-revision rejection.
- `e2e/specs/manager-work-periods.spec.ts` is the browser journey for manager backfill and correction.
- `e2e/specs/work-period-contention.spec.ts` uses authenticated HTTP requests and observes MariaDB lock waits directly; it is not a browser journey.
- `e2e/specs/work-period-independent-save.spec.ts` exercises the save path and reads committed Work Period and projection rows from MariaDB; it is a concurrency and persistence proof, not a browser journey.
- `src/app/api/work-periods/route.test.ts` is an API contract test with mocked store and command modules; it does not prove MariaDB locking.
- Proof layers are described in the [e2e guide](../../../e2e/README.md) and [spec routing](../../../e2e/specs/README.md).
