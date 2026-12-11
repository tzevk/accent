# drizzle/<timestamp>_<name>/

**Scope:** the eight current forward migrations that use Drizzle v1 Kit v3 folder layout.

Each folder is one migration. It contains `migration.sql` and `snapshot.json`. The folder name, including its UTC timestamp, is permanent identity.

## Entry points

| Migration                                                                                                                         | What it establishes                                                                                                                                                  | Important constraints                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [20261126110147_work_periods](../../../drizzle/20261126110147_work_periods/migration.sql)                                         | `work_periods`, `user_activity_assignments.work_period_entries`, and the `logged_activity_assignments` compatibility view.                                           | Recorded intervals are authoritative. `date_completed` and `quantity` are stored on the period. A positive-interval check rejects `end_ms <= start_ms`. The view merges legacy `daily_entries` only when the projection exists. |
| [20261126120941_work_period_catalog_identity](../../../drizzle/20261126120941_work_period_catalog_identity/migration.sql)         | Stable catalog identity on assignments: `catalog_activity_id`, `catalog_sub_activity_id`, an index, and FK restrictions to `activities_master` and `sub_activities`. | Columns stay nullable for legacy rows. The command layer uses an explicit label fallback instead of inventing an identity.                                                                                                      |
| [20261130144318_proposal_rejection_reason](../../../drizzle/20261130144318_proposal_rejection_reason/migration.sql)               | `proposals.rejection_reason TEXT NULL`.                                                                                                                              | One column; no backfill.                                                                                                                                                                                                        |
| [20261202064700_repair_leave_lifecycle](../../../drizzle/20261202064700_repair_leave_lifecycle/migration.sql)                     | Employee ownership and half-day evidence on leave applications and attendance; fractional summary rollups; roleless linked-employee self-service.                    | Backfills only exact evidence: `Leave #<id>` marker, approved non-deleted application, matching employee/date, and audit listing that date. Unverified rows stay NULL.                                                          |
| [20261203162129_deleted_project_activity_entries](../../../drizzle/20261203162129_deleted_project_activity_entries/migration.sql) | Retention table for deleted work periods and legacy daily entries.                                                                                                   | No foreign keys by design, so deleting an assignment, user, or project cannot erase retained evidence. `payload` must be valid JSON.                                                                                            |
| [20261204091945_proposal_quotation_history](../../../drizzle/20261204091945_proposal_quotation_history/migration.sql)             | One editable draft per Proposal and append-only numbered revisions.                                                                                                  | Unique draft per Proposal. Unique `(proposal_id, revision_number)`. JSON validity checks. Saved revisions are immutable evidence in the module; the SQL enforces uniqueness, not immutability.                                  |
| [20261211045725_payroll_agreements](../../../drizzle/20261211045725_payroll_agreements/migration.sql)                             | Separate `payroll_agreements` table for reviewed Payroll Agreements (issue #501).                                                                                    | `legacy_profile_id` unique, so a previous profile copies once. Check constraints pair source ID with snapshot and require terms/reviewer/dates together. `employee_salary_profile` is untouched.                                |
| [20261211045936_submitted_timesheet_evidence](../../../drizzle/20261211045936_submitted_timesheet_evidence/migration.sql)         | Versioned recorded Timesheet submissions per Employee and month, with evidence JSON and Payable Hours.                                                               | Unique `(employee_id, month, version)`. Evidence must be valid JSON and hours are `DECIMAL(16,9)`. Employee and submitting-user foreign keys restrict deletion of recorded evidence.                                            |

## Boundaries and decisions

- **Work Periods:** [src/server/work-periods/commands.ts](../../../src/server/work-periods/commands.ts) owns period writes and projection refresh. [deleted-entries.ts](../../../src/server/work-periods/deleted-entries.ts) owns the retention table. [ADR-0038](../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) is the decision record.
- **Leave lifecycle:** [src/server/leaves/manual-sandwich.ts](../../../src/server/leaves/manual-sandwich.ts) and the leave routes consume the ownership and half-day fields. [ADR-0005](../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md) owns the warning/deduction rule.
- **Proposal quotation:** [src/server/proposals/quotation.ts](../../../src/server/proposals/quotation.ts) writes drafts and revisions. [src/server/proposals/db-schema.ts](../../../src/server/proposals/db-schema.ts) is a partial mapping, not a generation source.
- **Payroll agreements:** [src/server/payroll-agreements/index.ts](../../../src/server/payroll-agreements/index.ts) copies previous Salary Profiles into `payroll_agreements` as unreviewed records. The legacy table stays read-only (ADR-0040).
- **Submitted Timesheet evidence:** [src/server/timesheets/submissions.ts](../../../src/server/timesheets/submissions.ts) records versioned `employee_timesheet_submissions` rows from Work Period plus legacy-entry evidence. Rows are never rewritten; a changed revision submits a new version.
- **Idempotence is local, not runner-owned.** The runner executes each migration once by ledger, but `repair_leave_lifecycle` also guards its data claims against NULLs. Do not rely on re-running a folder after a partial manual edit.

## Workarounds and traps

- `20261126110147_work_periods` replaces the `logged_activity_assignments` view. Its `CASE` deliberately exposes malformed legacy JSON unchanged when no projection exists. A later projection must not be hidden by invalid legacy data.
- The view's `daily_entries` is derived. `actual_hours` and estimate columns remain base values. Read [the SQL](../../../drizzle/20261126110147_work_periods/migration.sql) before changing report queries.
- `20261202064700_repair_leave_lifecycle` uses `BINARY` comparisons and a `Leave #<id>` regex. A normal string comparison would be collation-sensitive. Half-day detection accepts either the application flag on a one-day range or an existing `HD` attendance status.
- The roleless-user backfill touches only `users.permissions`. It appends missing `leaves:read` and `leaves:create`; non-array JSON is left untouched because its meaning is ambiguous.
- `snapshot.json` files carry no DDL. Editing one to "describe" a table would break the chain; author another forward migration instead.
- Applied folders must not be renamed or moved. The hash includes the full folder name.

## Related context

- [Drizzle catalog and runner](README.md)
- [Historical callbacks](history/README.md)
- [Database standards](../../../CODING_STANDARDS.md#database-and-data-invariants)
- [Local database authoring](../../../docs/agents/local-database.md#database-authoring-and-migrations)
- Work Period browser coverage is indexed in [the verification map](../../../docs/agents/verification-map.md).
