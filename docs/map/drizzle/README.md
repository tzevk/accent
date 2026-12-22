# drizzle/

**Scope:** the migration catalog: one historical callback ledger and twenty-one forward SQL migrations.

`drizzle/` stores schema history, not a generated mirror of the database. Read it before changing a table, reviewing a migration, or explaining how an environment reached its current schema.

## Entry points

| Path                                                            | Responsibility                                                                                                                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [drizzle.config.ts](../../../drizzle.config.ts)                 | Kit configuration. Dialect `mysql`, schema glob `./src/server/**/db-schema.ts`, output `./drizzle`. Root ownership is [configuration](../configuration.md). |
| [history/manifest.json](../../../drizzle/history/manifest.json) | Fixes the order and stable IDs of 68 translated historical callbacks.                                                                                       |
| [history/](history/README.md)                                   | Historical Knex callbacks translated to Drizzle, plus the manifest.                                                                                         |
| [native](native.md)                                             | Eighteen v3 folders named `<UTC timestamp>_<name>/`, each with `migration.sql` and `snapshot.json`.                                                         |
| [scripts/db-migrations.ts](../../../scripts/db-migrations.ts)   | Catalog reader, ledger adoption, locking, execution, and post-apply verification.                                                                           |
| [scripts/migrate.ts](../../../scripts/migrate.ts)               | `apply` and `status` CLI. `package.json` exposes them as `migrate` and `migrate:status`.                                                                    |

## Two tracks, one catalog

The runner reads `history/` first, then every native folder. The combined array is the only migration order.

- **Historical callbacks** are TypeScript modules with `export async function up(db)`. Each file's SHA-256 is its ledger hash. `created_at` is its 1-based manifest position.
- **Native migrations** are native MariaDB SQL. The runner reads them through `drizzle-orm/migrator`. Their identity is SHA-256 of the full folder name, a NUL byte, and Kit's SQL hash. `created_at` is the folder's UTC timestamp in milliseconds.
- The ledger is `__drizzle_migrations` with `(id, hash, created_at)`. Historical and native rows share it.

The config sets no migrations-table override, so Kit's default `__drizzle_migrations` name stands, and the Accent runner hardcodes the same name. It also sets no `strict` or `verbose` mode. The `schema` glob does not include `drizzle/`; migrations are inputs to the database, not a schema source.

`npm run migrate:make -- --name descriptive_name` is Kit's custom-migration path. It creates a folder with an empty or template `migration.sql` and a chain-only `snapshot.json`. Write and review forward MariaDB SQL; commit the whole folder.

## What the snapshots mean

The twenty-one snapshots contain an `id`, `prevIds`, `version: 6`, `dialect: "mysql"`, empty `ddl`, and empty `renames`. They record Kit's migration identity graph, not a schema diff and not the ledger's linear order. `20261126110147_work_periods` points at the zero UUID, and the chain runs through `20261204091945_proposal_quotation_history`. From there the identity graph forks: `20261215143541_frappe_payroll_inputs` points back to `20261204091945_proposal_quotation_history`, while the deputation/payroll branch continues through `20261214174422_deputation_receipts`. `20261217095914_salary_profile_hardening` merges both branches with those two snapshots in `prevIds`, and `20261221061134_external_team_members` then `20261222063830_paid_and_earned_leave_policy` and `20261222070323_manual_leave_debits` continue from it. The `__drizzle_migrations` ledger remains one linear history ordered by folder timestamp; `prevIds` never changes execution or adoption order. See [Native migrations](native.md#snapshot-lineage-and-ledger-order).

This is expected because the SQL is authored by hand. Kit is not asked to compare `src/server/**/db-schema.ts` with the database.

## Boundaries and decisions

- **The Drizzle schema is partial.** Only [leads](../../../src/server/leads/db-schema.ts) and [proposals](../../../src/server/proposals/db-schema.ts) are mapped, and only for their query modules. Most tables have no Drizzle mapping. Never treat the glob as a complete schema or a generation source.
- **The runner is the only apply route.** Do not use `drizzle-kit migrate`, schema push, pull, or the ORM `mysql2` migrator. Drizzle v1 tries to add `name` and `applied_at` to Accent's ledger and cannot match synthetic historical IDs.
- **Forward only.** There are no batch down migrations. Correct a mistake with another forward migration and recover from a verified MariaDB backup.
- **No shared journal.** Do not recreate `drizzle/meta/_journal.json`. v3 stores each snapshot beside its SQL. An empty legacy `meta/` directory is tolerated; a non-empty one fails the runner.
- **Folder names are identity.** The full name sets order and the ledger hash. Renaming an applied folder fails even when its SQL and timestamp are unchanged. Distinct names may share one UTC second and stay ordered.

Canonical rules live in [database and data invariants](../../../CODING_STANDARDS.md#database-and-data-invariants) and [local database operations](../../../docs/agents/local-database.md#database-authoring-and-migrations).

## Ledger adoption

On an existing database, `npm run migrate` does not replay history. It accepts:

1. an exact prefix of the canonical manifest;
2. production's complete 68-row order, where positions 59–61 are manifest entries 60, 61, 59; or
3. the test layout with 67 rows: positions 49–51 are manifest entries 51, 49, 50, and `20261104100000_ticket_department_email_routing.ts` is absent.

Adoption records canonical Drizzle hashes without changing `knex_migrations`. The missing test entry runs at its canonical position between the adopted rows. Any other gap, duplicate, permutation, unknown name, or untracked non-empty database fails closed.

## Workarounds and traps

- The runner takes a named MySQL advisory lock for 30 seconds, keyed by `accent:drizzle-migrations:<database>`. A second runner waits, then fails rather than overlap.
- Each executed migration and its ledger row share one transaction. Adopted rows are ledger inserts only.
- The ledger is verified row by row after apply: exact hash, exact `created_at`, no extra rows. A failed check fails the command.
- Native SQL runs statement by statement from Kit's split. A failing statement aborts the transaction.
- Native SQL must not join `users.id` through `CAST(id AS CHAR)` against `JSON_TABLE` text columns: the connection collation (`utf8mb4_unicode_ci`) and `JSON_TABLE` (`utf8mb4_general_ci`) differ. Guard text identities with a digits regex, cast to an integer, and compare numerically; normalize string columns from other charsets (such as `vendors.vendor_name` in `utf8mb3_general_ci`) to one explicit collation before `COALESCE` or comparison.
- `apply --through <original-filename>` stops after a historical entry and skips every native migration. It accepts a manifest filename with its original `.js` or `.ts` suffix. A bare native folder name is not a valid limit.
- A database with tables but neither ledger fails as untracked state. Populate `knex_migrations` or start from an empty database.
- Historical callbacks import `executeMigrationSql` from [scripts/migration-sql.ts](../../../scripts/migration-sql.ts), which preserves quoted `?` characters and supports `??` identifiers.

## Related context

- [Historical callbacks](history/README.md)
- [Native migrations](native.md)
- [Development seeds](../seeds/README.md)
- [Historical Knex adoption and production cutover](../../../docs/app/payroll/salary-profiles-rollout.md) shows an approved `--through` rollout.
- [Migration runtime tests](../../../scripts/testing/db-migrations.test.ts) cover prefix adoption, the two known layouts, rejected permutations, and hash mismatches. They are proof of intended behavior, not a claim that they passed.
