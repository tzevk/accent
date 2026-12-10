# drizzle/history/

**Scope:** 68 historical migrations translated from Knex, plus the manifest that fixes their order and IDs.

These callbacks are historical, but fresh databases still execute them. The deployed `knex_migrations` table remains evidence of the original run, not an active migration path.

## Entry points

- [manifest.json](../../../../drizzle/history/manifest.json) is a strict, sorted array of 68 original filenames. The extension is part of the ID.
- Each callback exports `up(db)` and imports `executeMigrationSql` from [scripts/migration-sql.ts](../../../../scripts/migration-sql.ts).
- [scripts/db-migrations.ts](../../../../scripts/db-migrations.ts) resolves each manifest name to a `.ts` source, hashes the source file, and treats the 1-based array position as `created_at`.
- [scripts/migrate.ts](../../../../scripts/migrate.ts) applies or reports status. [Drizzle catalog](../README.md) owns adoption rules.

## Order and identity

| Rule                                    | Consequence                                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Manifest order is execution order.      | Inserting a new entry in the middle changes every later `created_at` and breaks existing ledgers. New work belongs in a native folder. |
| The source file is always `.ts`.        | The manifest keeps `.js` IDs for original Knex files. Renaming a source file breaks hash lookup.                                       |
| Hash is SHA-256 of the callback source. | Whitespace or comment edits change the hash and fail ledger validation after apply.                                                    |
| The manifest holds exactly 68 entries.  | The schema rejects extra, missing, unsorted, or path-bearing names.                                                                    |

## What the files contain

| Era                  | Files                                                                                              | Current relevance                                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline             | [20260722080106_baseline_schema.ts](../../../../drizzle/history/20260722080106_baseline_schema.ts) | Creates 110 tables from a 2026-07-22 production dump. `SET FOREIGN_KEY_CHECKS = 0` allows any creation order. It is marked applied on production, never executed there.                                                         |
| Early fixes          | `20260722091927` to `20260731000000`                                                               | Bank documents, quotation index, duplicate-index cleanup, payment issues, assignment detail columns, invoice number format.                                                                                                     |
| Soft delete          | `20260803120000` to `20260803160000`, `20260804120000`                                             | Adds `deleted_at`/`deleted_by` and active-row unique columns. `20260803130000` remains as a defensive correction for databases that received the earlier composite key, which was toothless with NULL `deleted_at`.             |
| Masters and presence | `20260804130000`, `20260805100000`, `20260810120000`, `20260811100000`, `20260812120000`           | Deliverables masters, user presence, sessions, Smart Office attendance logs.                                                                                                                                                    |
| Projects and leave   | `20260821120000` to `20260826100000`                                                               | Rate-key rename, project column drift repair, leave tables, permission repairs, production role grants, roleless self-service.                                                                                                  |
| Payroll and limits   | `20260902090000` to `20260928120000`                                                               | Notifications, dead run-era table drops, audit enum growth, slip hours basis, active document numbers, rate-limit buckets.                                                                                                      |
| Expenditure          | `20261006120000` to `20261009000000`                                                               | Recognition fields, payroll allocations, canonical orders, supplier invoices, consumption, accruals, other expenses, petty cash, non-operating charges, settlements, currency, budgets, close, revisions, identifier collation. |
| Leads                | `20261019120000` to `20261020210000`                                                               | Owner reference, legacy review, activity log, corrections, canonical conversion, transferred-work link.                                                                                                                         |
| Late schema          | `20261027120000` to `20261115140000`                                                               | Presence activity signal, account links, ticket routing, project scopes and roles, lead policy, MOM project link, run rosters, salary revisions.                                                                                |

## File-specific traps

- **Baseline duplicates are real schema.** It preserves 60 identical unique keys on `outgoing_quotations`, 63 on `cash_vouchers`, and 2,457 identical `projects` foreign keys. Later migrations drop some quotation keys; the rest remain. Do not "clean up" the baseline by editing it.
- **Baseline is a dump, not a design.** `utf8mb3` tables, generated columns, duplicate indexes, and wide denormalized rows all come from production. Treat the dump as current schema evidence, not a style guide.
- **Data repairs use exact evidence.** `20260825120000` seeds leave types and grants by role code. `20260825140000` restores permissions after a JSON double-parse bug. `20260826080000` grants admin-coded production roles. `20260826100000` grants roleless users directly.
- **The permission parsers accept two shapes.** mysql2 may return `LONGTEXT` as a parsed array or a string. The callbacks handle both; a future reader that assumes JSON text can silently empty a grant set.
- **Project scopes and team roles have their own proof.** [permission-scopes-migration.test.ts](../../../../src/lib/project-rights/permission-scopes-migration.test.ts), [team-role-migration.test.ts](../../../../src/lib/project-rights/team-role-migration.test.ts), and [lead-policy-migration.test.ts](../../../../src/lib/project-rights/lead-policy-migration.test.ts) exercise those callbacks' repair logic.
- **Account links import runtime code.** [20261028120000_user_account_employee_links.ts](../../../../drizzle/history/20261028120000_user_account_employee_links.ts) imports [src/utils/account-link-audit.ts](../../../../src/utils/account-link-audit.ts) and refuses to change anything when the read-only audit finds blockers.
- **Lead repairs never guess.** See [ADR-0031](../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md) and [ADR-0032](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md). `20261019120000` and `20261019130000` preserve raw labels; several Proposals stay a conflict.
- **Salary revisions backfill evidence.** [20261115140000_salary_profile_revisions.ts](../../../../drizzle/history/20261115140000_salary_profile_revisions.ts) writes an ambiguity ledger instead of inventing agreement links. The cutover is documented in [salary profiles rollout](../../../../docs/app/payroll/salary-profiles-rollout.md).
- **Comments describe the old runner in places.** Some say `down()` or "Knex". The active runner calls only `up`; no down callback is wired.
- **Idempotence is per file and best-effort.** Many callbacks guard `information_schema`; others (baseline, session/table creation without `IF NOT EXISTS`) assume a clean target. The ledger, not the SQL, is the first line of defense.

## Boundaries and decisions

Canonical rules are [database and data invariants](../../../../CODING_STANDARDS.md#database-and-data-invariants). Soft-delete exceptions and the DDL cleanup history are in [the DDL audit](../../../../docs/explanations/DDL_AND_SOFT_DELETE_AUDIT.md). Historical adoption is documented in [local database operations](../../../../docs/agents/local-database.md#database-authoring-and-migrations).

The callbacks change tables; they do not own application behavior. Read the consuming module for current semantics after a migration. Do not add new files here: this folder is a closed historical set.

## Related context

- [Drizzle catalog and runner](../README.md)
- [Native migrations](../native.md)
- [Development seeds](../../seeds/README.md)
- [Migration runtime tests](../../../../scripts/testing/db-migrations.test.ts)
