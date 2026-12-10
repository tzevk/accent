# scripts/leads-integration

**Scope:** the tracked Leads authenticated-HTTP harness: `cli.ts`, `client.ts`, `runner.ts`, and `support.ts`. Scenario files are indexed under [scenarios](scenarios/README.md).

The harness runs the real Next server against a freshly created disposable MariaDB database. It logs in over HTTP and verifies persistence with an independent reader.

## Files

| File                                                           | Responsibility                                                              |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [cli.ts](../../../../scripts/leads-integration/cli.ts)         | Calls `runLeadsIntegration(resolveSafetyTarget)`.                           |
| [support.ts](../../../../scripts/leads-integration/support.ts) | Target validation, connections, password hashing, run ids, CSV escaping.    |
| [client.ts](../../../../scripts/leads-integration/client.ts)   | HTTP client types, Zod response parsers, reader and fixture types.          |
| [runner.ts](../../../../scripts/leads-integration/runner.ts)   | Migration cutovers, fixtures, server lifecycle, scenario dispatch, cleanup. |

## Target safety

`support.ts` requires `INTEGRATION_DB_HOST`, `INTEGRATION_DB_PORT`, `INTEGRATION_DB_NAME`, and `INTEGRATION_DB_USER`. The password may be empty.

- Host must be `127.0.0.1`, `::1`, or `localhost`.
- Name must match `^[A-Za-z0-9_]+$` and contain `integration`.
- Names matching `prod`, `stag`, `accent_crm_dev`, `_dev_`, or `crmaccent` are refused.
- A name equal to a configured `DEV_DB_NAME`, `STAGING_DB_NAME`, or `PROD_DB_NAME` is refused. The check also reads the `.env` values for those keys.

`serverEnv` pins `NODE_ENV=development`, `DB_HOST`, `DB_PORT`, and every branch name, user, and password to the disposable target. TLS is off. The reader uses its own mysql2 connection, never the app pool.

## Run flow

| Step                   | Behaviour                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| Create database        | `CREATE DATABASE` with utf8mb4; an existing name aborts.                                    |
| Pre-369 history        | Applies history `before` the Lead cutover.                                                  |
| Pre-migration fixtures | Seeds 11 login users, a duplicate-name pair, legacy Leads, and a legacy scheduled Lead.     |
| Lead cutover           | Applies history through `20261019120000_lead_owner_stable_reference.ts`.                    |
| Legacy Proposals       | Seeds duplicate and single Proposal links.                                                  |
| Review cutover         | Applies through `20261019130000_lead_legacy_review.ts`.                                     |
| Activity log           | Applies through `20261020120000_lead_activities.ts`.                                        |
| Transferred-work seed  | Inserts a Proposal follow-up and a Lead activity that points at it.                         |
| Remaining migrations   | Applies every pending native migration.                                                     |
| Feature fixtures       | Seeds lifecycle, conversion, soft-delete, and proposal-progress data.                       |
| Ledger check           | Requires the ledger and zero pending migrations.                                            |
| App                    | Starts `next dev` on `LEADS_INTEGRATION_PORT` (default 31369); adds `--webpack` on Windows. |
| Login                  | Logs each fixture user in through `POST /api/login` from its own `127.0.0.x` address.       |
| Scenarios              | Runs the selected list in source order.                                                     |

The fixture password is `Lit369-pass!`. Eleven real logins would otherwise share one rate-limit bucket.

## Independent evidence

`client.ts` parses HTTP bodies with Zod and exposes reader methods for Leads, reviews, Proposals, Projects, activities, corrections, stage history, conversions, follow-ups, users, queue counts, and report fixtures. `fixtureRows` and `fixtureWrite` are direct database helpers for scenario setup.

`assertLeadUnlocked` opens a transaction, selects the Lead row `FOR UPDATE NOWAIT`, asserts it exists, then rolls back. It proves a repeated conversion left no lock behind.

Every scenario asserts both the HTTP result and the persisted row. The reader is a separate mysql2 connection; it does not reuse the app pool.

## Scenario selection and cleanup

`LEADS_INTEGRATION_SCENARIO=<exact name>` runs one scenario. Setup still creates and migrates a fresh database. A name matching nothing fails before reporting PASS.

The runner currently dispatches 93 scenario names. The operator guide describes 85; treat `runner.ts` as current and flag the prose gap rather than copying the stale count.

On success and failure it stops the app, closes the reader, and drops the database. A failed drop is a run failure. On Windows it kills the dev-server process tree with `taskkill /T /F` so the port and `.next/dev` lock are released.

`--keep` or `LEADS_INTEGRATION_KEEP=1` retains the server and database only after a full pass. It prints two logins and waits forever. Drop the database manually afterwards.

## Workarounds and traps

- Migration cutovers are named IDs, never pattern discovery. A changed historical filename breaks the staged run.
- The conversion rollback trigger exists only in the disposable database. Production code has no failure switch.
- Scenarios share real per-session rate limits of 120 requests per minute, so they spread writes and reads across fixture users.
- The Windows Webpack flag works around intermittent HTML 404s for API routes under Turbopack.
- The harness mutates its own disposable database. Cleanup drops it on success and failure; a failed drop is itself a run failure. `--keep` retains it only after a full pass.

## Related context

- [Leads integration operator guide](../../../app/leads/integration.md) owns scenario descriptions, keep mode, CI placement, and troubleshooting.
- [Scenarios](scenarios/README.md) indexes the workflow and report scenario files.
- [Local database operations](../../../agents/local-database.md) owns the MariaDB instance and shell variables.
- [Migration orchestration](../migrations.md) owns adoption and native apply rules.
- [ADR-0031](../../../adr/0031-legacy-lead-review-and-canonical-proposal.md) and [ADR-0032](../../../adr/0032-lead-activity-log-and-conversion-handoff.md) own the Lead review, activity, and handoff contracts.
