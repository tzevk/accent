# src/server/work-periods

**Scope:** Work Period commands, legacy Daily Activity Entry edits, persistence, dashboard history, request validation, and deletion archive.

A Work Period records one Project Activity interval with start and end epoch milliseconds. `work_periods` is authoritative and stores exactly one worker identity: `employee_id` for an Employee or `external_user_id` for an External Team Member's User Account. The database check constraint rejects rows with both or neither. An External Team Member is an active vendor-linked User Account with no Employee link; its Work Periods keep that User Account as owner and never backfill an Employee. See ADR-0042 for the worker boundary. `user_activity_assignments.work_period_entries` is a derived projection. Historical `daily_entries` remain separate legacy records.

## Entry points

| File                                                                            | Responsibility                                                                                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [commands.ts](../../../../../src/server/work-periods/commands.ts)               | Create, update, and delete commands for Work Periods and legacy entries; worker resolution, assignment and project rules           |
| [store.ts](../../../../../src/server/work-periods/store.ts)                     | Caller-owned persistence, per-worker lock, overlap check, projections                                                              |
| [history.ts](../../../../../src/server/work-periods/history.ts)                 | Bounded dashboard pages and full-selection totals across Work Periods and Daily Activity Entries, tagged by member kind and vendor |
| [validation.ts](../../../../../src/server/work-periods/validation.ts)           | Zod schemas and `WorkPeriodCommandError` codes, including `EMPLOYEE_LINK_REQUIRED` and `EXTERNAL_ACCOUNT_REQUIRED`                 |
| [deleted-entries.ts](../../../../../src/server/work-periods/deleted-entries.ts) | Retains a deleted entry in `deleted_project_activity_entries`                                                                      |
| [commands.test.ts](../../../../../src/server/work-periods/commands.test.ts)     | Unit proof of date policy, legacy edit validation, manager attribution, and archive behavior                                       |

The HTTP caller is `src/app/api/work-periods/route.ts`. It authenticates, checks Project access and edit policy, prepares parsed request fields, then calls a command. The route opens the connection; the command opens the transaction.

## Transaction ownership

- `commands.ts` owns the command transaction. It sets `READ COMMITTED` on the connection, begins, commits once, and rolls back on failure.
- `store.ts` is caller-owned. It never begins, commits, or rolls back.
- `lockWorkPeriodOwner` locks `employees.id ... FOR UPDATE` for an Employee owner or `users.id ... FOR UPDATE` for an External Team Member owner. That row is the per-worker mutex across all Projects.
- `assertNoWorkPeriodOverlap` resolves the one owner, calls the same lock, then checks the half-open interval `[startMs, endMs)` with `start_ms < endMs AND end_ms > startMs`, filtered by `employee_id` or `external_user_id` respectively.
- Locking one worker row serializes writes. READ COMMITTED then sees the last committed save without locking the Work Period index range.
- `refreshWorkPeriodEntries` locks the assignment row and rebuilds the derived JSON in the same transaction.
- A failed rollback is ignored so it cannot mask the original command failure.

## Command workflow

Create validates the actor's worker identity, Project access, and assignment. A self save needs either a live active Employee link (active User Account) or an active vendor-linked User Account with no Employee link, and current Project Team membership. The command-level self guard rechecks the active User Account, and the route rejects an inactive Employee with `EMPLOYEE_LINK_REQUIRED` just like an inactive vendor account with `EXTERNAL_ACCOUNT_REQUIRED`. The self worker is derived from the session: a caller-supplied external id must equal the session user id, and supplying both identities is invalid. A self save can target a past or current IST date. A manager save resolves the assignment to either its linked active Employee or an active External Team Member User Account on a live Vendor; an External Team Member assignment has `employee_id` null and never receives an Employee link.

Update and delete locate the period before the transaction, then re-read it under the recorded worker's lock. Corrections keep the period's recorded Employee or External Team Member and assignment. A manager correction cannot adopt a different worker or assignment identity from a changed assignment. A self update or canonical delete requires the caller's active Employee link or active vendor-linked account to match the Work Period's recorded worker, the assignment to belong to the caller, and current Project Team membership; the date no longer limits self-service corrections.

Every create, update, and delete rebuilds the assignment projection. A self save also writes `user_activity_logs` evidence. A manager save does not.

Delete first archives the original entry, then deletes the canonical period, then rebuilds the projection. For an External Team Member period the archive row's `employee_id` is null and the original period record in the JSON payload keeps `externalUserId`.

A legacy edit and delete lock the addressed assignment row and accept only the caller's own assignment on the Project. Both compare the SHA-256 revision of the full `daily_entries` array; a mismatch fails with `409 WORK_PERIOD_WRITE_FAILED`. A vendor-linked account with no Employee link must still be active with a live Vendor to edit or delete its historical entry. The edit rewrites only the selected entry's date, hours, quantity, and remarks, preserves unknown entry fields and the recorded Employee attribution, keeps the parent hours and quantity aggregates aligned, rebuilds the assignment projection, and writes self-save evidence. It requires no Employee link for an ordinary account. An edit writes no archive row; a legacy delete still archives the original before removing it.

## Date and quantity policy

- IST (`Asia/Kolkata`) decides calendar dates.
- An owner on the current Project Team can create and edit canonical Work Periods on past or current IST dates. The User Account must be an active Employee link or an active vendor-linked External Team Member with no Employee link; that worker identity supplies canonical attribution.
- End must be after Start and must not be in the future.
- Date Completed defaults to the period end date. It cannot be in the future.
- Quantity defaults to 0 and must be a non-negative finite number.
- Overnight periods stay one row. `workPeriodDailyEntries` credits elapsed time to each covered date.
- A week read includes quantity-only rows whose Date Completed is in that IST week.
- Self service can delete an older period while it remains on the team and its worker account remains active and writable; the archive preserves it. Historical Daily Activity Entries can be edited or deleted by their owner with the entry revision, even without an Employee link; a vendor-linked account with no Employee link must still be active with a live Vendor. A legacy edit changes only the recorded date, hours, quantity, and remarks; it never invents Start or End times.

These rules follow [ADR-0038](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md).

## Assignment and Project rules

- Self service selects Discipline, Activity, and optional Sub-activity from the catalog. Sub-activity is required when the Activity has children.
- Matching prefers stable `catalog_activity_id` identity, then accepts a pre-patch assignment with `catalog_activity_id` empty and `activity_id` equal to the Activity Master id when discipline and sub-activity are compatible, then accepts a unique plain legacy label. A combined legacy label is recognized only when it is exactly `Activity - Sub` for a matching nonempty Sub-activity, the Discipline is compatible, catalog IDs do not conflict, and an unambiguous `findBlobActivity` match has the same Project activity UUID.
- Reuse backfills missing Discipline and catalog identity on the assignment row through the existing update; a legacy assignment retains its display name.
- A self save reuses or creates a `user_activity_assignments` row keyed by the actor and worker owner: an Employee row matches its Employee id, while an External Team Member row matches `employee_id IS NULL` and stores no Employee link. It mirrors the selected activity into the Project's `project_activities_list` JSON. Syncing preserves an existing split project `activity_name` rather than replacing it with the legacy assignment label.
- A manager save uses an existing assignment resolved as either an Employee assignment with a live linked Employee or an External Team Member assignment whose vendor-linked User Account is active and has a live Vendor and an empty Employee reference. A blank assignment Employee is filled only for an Employee owner after the save passes lock and link checks; External Team Member attribution is never backfilled.
- `listManagerAssignments` returns `memberKind`, `employeeId`, `externalUserId`, `vendorId`, and `vendorName` plus separate correction maps for Employee and External Team Member assignments. An assignment that cannot resolve to one valid worker is skipped rather than offered.
- Current Project Team membership gates every save. The route resolves project rights with `allowExternalParticipation` for self and legacy writes while keeping workspace access closed; manager writes require `project_activity.edit`.

## Projection and archive

`refreshWorkPeriodEntries` reads every period for the assignment and rebuilds date buckets. It rounds hours to six decimals and quantity to two. No rows produces a `NULL` projection. Legacy `daily_entries` is untouched. Dashboard history filters canonical periods by the resolved `employee_id` or `external_user_id` and reports `memberKind` and `vendorName`; legacy rows inherit the target account's worker kind.

Deleted entries go to `deleted_project_activity_entries` with kind `work_period` or `legacy_daily_entry`, original identifiers, actor, and JSON payload. Legacy daily-entry edits and deletes use a SHA-256 revision of the full entries array as the concurrency token. Both check ownership and current Project Team membership and, for a vendor-linked account without an Employee link, require the account to be active with a live Vendor; they otherwise need no Employee link. An edit preserves unknown fields and leaves the delete archive untouched.

## Schema boundary

This folder has no Drizzle schema file. It queries `work_periods`, `user_activity_assignments`, `projects`, `employees`, `users`, and `vendors` with raw SQL through Drizzle's `execute`. The migration-authored schema is canonical: `work_periods.employee_id` is nullable, `work_periods.external_user_id` is nullable with an index and User foreign key, and the worker-identity check allows exactly one of the two.

## Related context and proof

- [Timesheets use recorded Work Periods](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)
- ADR-0042 defines the External Team Member worker identity and the Employee-versus-External attribution boundary.
- [Work Period command tests](../../../../../src/server/work-periods/commands.test.ts) prove backdated self-service saves and corrections, future and endpoint validation, manager attribution, archive writes, legacy edit validation with stale-revision rejection, pre-patch assignment reuse by Activity Master id, and External Team Member self/manager ownership, active-account checks including active vendor legacy edits/deletes, vendor assignment labels, and refusal of caller-supplied or cross-worker identities.
- [Work Period route tests](../../../../../src/app/api/work-periods/route.test.ts) cover the signed-in External Team Member week/history, manager external assignments and corrections, `noTeam`, and `EXTERNAL_ACCOUNT_REQUIRED`/`EMPLOYEE_LINK_REQUIRED` refusals with mocked commands.
- `e2e/specs/manager-work-periods.spec.ts` is the browser journey for manager backfill and correction.
- `e2e/specs/work-period-contention.spec.ts` uses authenticated HTTP requests and observes MariaDB lock waits directly; it is not a browser journey.
- `e2e/specs/work-period-independent-save.spec.ts` exercises the save path and reads committed Work Period and projection rows from MariaDB; it is a concurrency and persistence proof, not a browser journey.
- Proof layers are described in the [e2e guide](../../../e2e/README.md) and [spec routing](../../../e2e/specs/README.md).
