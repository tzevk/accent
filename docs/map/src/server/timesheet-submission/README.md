# src/server/timesheet-submission

**Scope:** persistence and the payrolled transition for monthly Timesheet submissions (#491). The pure snapshot/version rules live in [src/lib/timesheet-submission.ts](../../../../src/lib/timesheet-submission.ts).

## Purpose

An Employee submits one IST month from My Timesheet for payroll. The submission freezes the exact Payable Hours and the recorded evidence behind them, so payroll consumes a deliberate version rather than whatever the Timesheet currently shows. A later correction appends a version; a version already recorded on a Payroll Slip never changes.

## Entry points

| File                                                                                               | Role                                                                                              |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [db-schema.ts](../../../../src/server/timesheet-submission/db-schema.ts)                           | Drizzle mapping for `employee_timesheet_submissions`.                                             |
| [store.ts](../../../../src/server/timesheet-submission/store.ts)                                   | Strict work read, `submitTimesheet`, current-version reads, and `markTimesheetPayrolled`.         |
| [store.integration.test.ts](../../../../src/server/timesheet-submission/store.integration.test.ts) | Opt-in MariaDB proof of persistence, zero, ambiguity, resubmission, and the payrolled transition. |

Callers:

- `POST /api/me/timesheet` derives the Employee from the session and calls `submitTimesheet`.
- `GET /api/me/timesheet` and `GET /api/reports/timesheet-report` call `loadLatestTimesheetSubmission` beside the live report read.
- Payroll (#492) reads `loadMonthTimesheetSubmissions(month, { db })` on the generation transaction for hourly members and prices only a `submitted` version. Draft creation never calls `markTimesheetPayrolled`; #494 calls it in the same savepoint that submits the Payroll Slip.

## Boundaries and decisions

- **One row per version.** `employee_timesheet_submissions` is append-only. `UNIQUE(employee_id, month, version)` is the version identity; the highest version is current.
- **Status.** `submitted` is current and eligible for payroll. `superseded` was replaced before a slip used it. `payrolled` was consumed by a submitted Payroll Slip and is never updated by a later submission.
- **Strict evidence read.** `readTimesheetWorkEvidence` reads the same effective `logged_activity_assignments.daily_entries` as the Timesheet report, including historical Daily Activity Entries and Work Period slices. A query failure is `work_read_failed`; an unreadable payload is `work_evidence_invalid`. Neither becomes zero. No attendance-derived hours are ever included.
- **Employee lock.** Submission locks the `employees` row, the same lock Work Period writes take, then reads work and inserts the version. Concurrent submissions therefore version in order.
- **No pay calculation here.** This module stores hours and evidence. Hourly pricing lives in `payroll-calculation.js` (#492); the payrolled transition belongs to per-slip submission (#494).
- **Payrolled transition.** `markTimesheetPayrolled` locks the submission row, accepts only `submitted`, is idempotent for the same Payroll Slip, and refuses a different slip or a superseded row. The Payroll Slip foreign key is `RESTRICT`: a slip that recorded a version cannot be silently deleted.

## Consumer contract for #492

- `loadMonthTimesheetSubmissions(month, { db })` returns the highest version per Employee. Filter on `status === 'submitted'` to price a draft; `payrolled` means a slip already recorded it and must not be paid again. Pass the caller's transaction connection so the read shares its snapshot.
- `payable_hours` is the canonical 4-decimal string. Price it as recorded; never re-read the live Timesheet for a version already selected.
- `evidence` is `null` only when stored JSON cannot be decoded; do not price that record.
- Call `markTimesheetPayrolled({ submissionId, payrollSlipId })` inside the slip-submission transaction (#494), never during draft creation. A `false` result names `not_found`, `already_payrolled`, or `superseded`; the transition itself still opens its own transaction until #494 adds a connection-scoped variant.

## Verification

Focused Vitest covers the pure rules and the self-service HTTP contract. The MariaDB test runs only against the owned disposable database:

```sh
DEV_DB_NAME=accent_486_t491 DB_HOST=127.0.0.1 DB_PORT=33369 \
DEV_DB_USER=root DEV_DB_PASSWORD= \
TIMESHEET_SUBMISSION_DB_TEST=1 \
npm test -- src/server/timesheet-submission/store.integration.test.ts --run
```

The table is created by `drizzle/<timestamp>_timesheet_submission/migration.sql`; apply it with `npm run migrate` and inspect with `npm run migrate:status`.

## Related context

- [ADR-0039](../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md) records the submitted-Timesheet eligibility rule.
- [ADR-0038](../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) owns Work Period attribution.
- [Activity daily entries](../../../../docs/explanations/activity-daily-entries.md) explains the effective evidence read.
- [Timesheet report](../app/reports/timesheet-report/README.md) renders the shared grid and submitted state.
- [My Timesheet](../app/user/README.md) is the Employee submission surface.
