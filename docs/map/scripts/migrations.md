# scripts — migration orchestration

**Scope:** `migrate.ts`, `db-migrations.ts`, `migration-sql.ts`, and `migration-target.ts`.

These files are the only supported schema apply route. They translate the historical Knex ledger into a Drizzle ledger, then apply native Drizzle folders.

## Files

| File                                                        | Responsibility                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [migrate.ts](../../../scripts/migrate.ts)                   | Parses `apply`, `apply --through <original filename>`, and `status`; connects; reports before and after. |
| [db-migrations.ts](../../../scripts/db-migrations.ts)       | Reads manifests and folders, validates ledger state, locks, applies, records hashes.                     |
| [migration-sql.ts](../../../scripts/migration-sql.ts)       | Binds `?` and `??` placeholders outside comments and quoted strings.                                     |
| [migration-target.ts](../../../scripts/migration-target.ts) | Selects `DEV_DB_*`, `STAGING_DB_*`, or `PROD_DB_*` from `NODE_ENV`.                                      |

## Target selection

`NODE_ENV` defaults to `development`. Only `development`, `staging`, and `production` parse. `DB_HOST`, `DB_PORT`, and the selected prefix's user and name are required. The password may be empty. TLS comes from `getDbSslConfig()`. A production target without TLS logs a SEC-20 warning and continues.

The runner accepts one `--through` value. It must match `YYYYMMDDHHMMSS_name.js|ts` and name an entry in `drizzle/history/manifest.json`. `--through` is inclusive; the internal `before` option is exclusive. Both limits together are rejected.

## History adoption

The manifest must list 68 strictly sorted filenames with no path separator. Each translated source file is `drizzle/history/<name>.ts`; its SHA-256 is the historical ledger hash. Adoption accepts only:

1. An exact canonical prefix of the manifest, including an empty prefix.
2. The one known complete production permutation.
3. The one known 67-row test ledger with its stated gap and order.

Every other gap, duplicate, permutation, unknown name, or longer ledger fails with the mismatching row number. An adopted row is recorded without replay. A missing legacy row is applied inside a transaction and recorded.

An empty database with tables or views other than the two ledgers is untracked state and fails. This prevents a half-built database from looking like a fresh target.

## Native folders

Each native migration is `drizzle/<UTC timestamp>_<name>/` with `migration.sql` and Kit's `snapshot.json`. The folder list must contain only `history/`, an empty `meta/` directory if present, and valid migration folders. Files at the root are rejected.

Folder names must decode to a real UTC timestamp. Kit metadata must match the folder name and carry a 64-character SQL hash. Native ledger identity is SHA-256 of `folderName`, a NUL byte, then Kit's SQL hash. The engine runs each statement and inserts the ledger row in one transaction.

## Apply flow

1. Read the full catalog and acquire `GET_LOCK` from `SHA2('accent:drizzle-migrations:' || DATABASE(), 256)` for up to 30 seconds.
2. Re-read state under the lock.
3. Create `__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)` if absent.
4. Apply missing history up to the requested limit.
5. When no limit is set, apply every missing native migration.
6. Re-read and require the exact expected applied and pending counts.
7. Release the lock. Release failure is fatal only after a successful apply.

There is no down migration and no schema push. A mistake is corrected by another forward migration. Historical hashes stay stable; renaming a native folder changes its identity.

## Workarounds and traps

- The SQL binder is lexical. It understands quoted strings, backslash escapes, doubled quotes, `#`, `-- `, and block comments. It does not parse SQL grammar.
- Without bindings and without `?`, the runner uses `sql.raw`. Otherwise it builds a Drizzle SQL chunk list.
- A missing binding, a non-string `??` binding, or an unused binding throws before execution.
- The ledger's `created_at` is the folder millisecond for native entries and the 1-based manifest position for historical entries. Both must match exactly.
- `db-migrations.test.ts` proves adoption and hash rejection with a fake connection. It does not prove a live MariaDB run.

## Related context

- [Database and data invariants](../../../CODING_STANDARDS.md#database-and-data-invariants) owns authoring, no-push, and production approval rules.
- [Migration contract tests](testing/README.md) describes the tracked adoption tests.
- [Local database operations](../../agents/local-database.md) owns the local MariaDB instance.
- [ADR-0031](../../adr/0031-legacy-lead-review-and-canonical-proposal.md) owns the Lead cutovers that the integration runner stages.
- [drizzle history manifest](../../../drizzle/history/manifest.json) is the fixed order and identity source.
