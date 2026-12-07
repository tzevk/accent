# scripts — development data

**Scope:** tracked seed, import, and verification scripts directly under `scripts/`.

Only [seed.ts](../../../scripts/seed.ts) is a documented current seed command. The other scripts are development fixtures, one-time migrations, or historical setup aids. Each file states its own target; several are unsafe outside a local development database.

## Files

| File                                                                                  | Role                                  | Target behaviour                                                    |
| ------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| [seed.ts](../../../scripts/seed.ts)                                                   | Current dev seed command              | Refuses non-development and unsafe targets.                         |
| [seed-queries.ts](../../../scripts/seed-queries.ts)                                   | Seed read and insert helpers          | Drizzle SQL over the caller's connection.                           |
| [seed-attendance-report-dev.js](../../../scripts/seed-attendance-report-dev.js)       | Attendance Report fixtures            | Refuses production, staging, or a database name without `dev`.      |
| [seed-account-head-master.js](../../../scripts/seed-account-head-master.js)           | Account-head master rows              | Direct `DB_*`; creates the table.                                   |
| [seed-category-master.js](../../../scripts/seed-category-master.js)                   | Category master rows                  | Direct `DB_*`; creates the table.                                   |
| [seed-description-master.js](../../../scripts/seed-description-master.js)             | Description master rows               | Direct `DB_*`; creates the table.                                   |
| [seed-dummy-data.js](../../../scripts/seed-dummy-data.js)                             | Historical empty-database helper      | Delegates to `npm run migrate` only with `ALLOW_STANDALONE_SEED=1`. |
| [seed-proj005-mock.js](../../../scripts/seed-proj005-mock.js)                         | PROJ-005 activity fixtures            | Always `DEV_DB_*`.                                                  |
| [seed-rahul-multi-project-cost.js](../../../scripts/seed-rahul-multi-project-cost.js) | Multi-project cost fixtures           | Always `DEV_DB_*`.                                                  |
| [seed-rahul-sharma-mock.js](../../../scripts/seed-rahul-sharma-mock.js)               | Salary profile and structure fixtures | `dbConnect()` follows `NODE_ENV`.                                   |
| [add-rahul-sharma-payroll.js](../../../scripts/add-rahul-sharma-payroll.js)           | Adds the fixture employee             | `dbConnect()` follows `NODE_ENV`.                                   |
| [import-salary-sheet.cjs](../../../scripts/import-salary-sheet.cjs)                   | Excel payroll-slip import             | `.env.local`; unprefixed `DB_*`.                                    |
| [migrate-activity-assignments.js](../../../scripts/migrate-activity-assignments.js)   | One-time JSON-to-table copy           | Follows `NODE_ENV`; upserts assignments.                            |
| [create_super_admin.sql](../../../scripts/create_super_admin.sql)                     | Historical manual SQL                 | Operator runs it by hand.                                           |
| [verify-proj005.js](../../../scripts/verify-proj005.js)                               | Read-only fixture check               | Always `DEV_DB_*`.                                                  |
| [verify-rahul-cost.js](../../../scripts/verify-rahul-cost.js)                         | Read-only cost report check           | Always `DEV_DB_*`.                                                  |

## Canonical seed

`seed.ts` resolves the environment through `migration-target.ts`, then refuses anything except `development`. It also requires a loopback host and a database name that does not look like production, staging, or the known production name, and is not equal to a configured staging or production name. It runs the two files under `seeds/` in separate transactions.

`seed-queries.ts` provides counts, lookups, and one insert primitive. `insertSeedRows` validates a consistent column set, escapes identifiers, binds values, and JSON-encodes object values. It is intentionally the only write primitive; reads stay explicit SQL.

## Attendance fixtures

`seed-attendance-report-dev.js` takes an optional `YYYY-MM` and defaults to `2026-09`. It refuses staging and production and any resolved database without `dev` in its name. The workplace must equal `REPORT_WORKPLACE` in `src/app/reports/attendance-report/workplace.ts`, or the report filters every seeded employee out.

One run deletes and rewrites its own scoped month: device codes, punches, holidays, authored statuses, and logged-hours assignments. It includes a night shift across midnight, a lone punch, a three-punch day, directionless punches, a two-device day, worked Sundays and holidays, and unmapped punches for the amber strip. It prints rollback SQL. Authored statuses override punch inference per ADR-0007.

## Legacy fixtures and traps

- `seed-account-head-master.js`, `seed-category-master.js`, and `seed-description-master.js` use unprefixed `DB_*` and run `CREATE TABLE IF NOT EXISTS`. That is development setup, not a migration path.
- `seed-proj005-mock.js` and `seed-rahul-multi-project-cost.js` always use `DEV_DB_*`, even when `NODE_ENV` says another environment. They find-or-create master rows and skip existing assignments.
- `seed-rahul-sharma-mock.js` and `add-rahul-sharma-payroll.js` use `dbConnect()`, which follows `NODE_ENV`. Running them under a production environment would target production. Use them only with an explicit development environment.
- The Rahul fixture scripts expect `admin@accent.test` and `rahul.sharma@accent.test`. The comments contain dev-only credentials; they are not a login contract.
- `import-salary-sheet.cjs` bypasses the prefixed target resolver. It reads `.env.local`, uses `DB_*`, and writes `payroll_slips`. Without `--replace-existing-month` it aborts when the month already has rows. It skips unmatched names and warns on deduction mismatch. Treat it as a historical import tool.
- `migrate-activity-assignments.js` is a one-time copy from `projects.project_activities_list`. It generates UUIDs for missing activity ids, validates users, and upserts by the assignment key. Do not rerun it as a migration.
- `create_super_admin.sql` is not a migration. Its password placeholder is `admin321`, not a bcrypt hash. The optional employee-link statements are commented out; the verification SELECTs run. Use the supported user-management flow instead.
- `verify-proj005.js` hardcodes user id `89` and April 2026. For a monthly profile, `verify-rahul-cost.js` recomputes an hourly rate from `gross_salary`, while payroll cost resolution prefers `employer_cost`. Use them as fixture sanity checks, not payroll proof.

## Related context

- [Database and data invariants](../../../CODING_STANDARDS.md#database-and-data-invariants) owns migration and pool rules.
- [Money and payroll](../../../CODING_STANDARDS.md#money-and-payroll) owns the pay formula and rate precedence.
- [Attendance report](../../../src/app/reports/attendance-report/workplace.ts) owns the workplace filter value.
- [ADR-0007](../../adr/0007-device-punches-override-stored-times.md) owns punch-versus-authored-status precedence.
- [Development seeds](../../../seeds/) holds the two current seed implementations.
