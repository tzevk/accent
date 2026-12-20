# scripts

**Scope:** tracked files directly under `scripts/`, with navigation to the harness subfolders.

These files hold development entry points, the migration orchestrator, operational safety tools, and test harnesses. Application code stays in `src/`.

## Entry points

| Command                                        | File                                                                            | Purpose                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------- |
| `npm run migrate` / `migrate:status`           | [migrate.ts](../../../scripts/migrate.ts)                                       | Apply or inspect the Drizzle ledger.                |
| `npm run migrate:prod` / `migrate:prod:status` | [migrate.ts](../../../scripts/migrate.ts)                                       | Same commands for an approved production target.    |
| `npm run seed`                                 | [seed.ts](../../../scripts/seed.ts)                                             | Run the two development seeds.                      |
| `npm run test:integration`                     | [leads-integration/cli.ts](../../../scripts/leads-integration/cli.ts)           | Leads HTTP scenarios against a disposable database. |
| `npm run test:e2e`                             | [e2e/cli.ts](../../../scripts/e2e/cli.ts)                                       | Playwright browser groups on owned runtimes.        |
| `npm run sweep:work-sessions`                  | [close-stale-work-sessions.mjs](../../../scripts/close-stale-work-sessions.mjs) | End inactive Work Sessions.                         |
| `npm run audit:account-links`                  | [audit-account-links.ts](../../../scripts/audit-account-links.ts)               | Read-only account-link audit.                       |
| `npm run security:preflight`                   | [predeploy-check.mjs](../../../scripts/predeploy-check.mjs)                     | Read-only deploy preflight.                         |
| `npm run security:scrub`                       | [scrub-stored-html.mjs](../../../scripts/scrub-stored-html.mjs)                 | Sanitize stored rich text.                          |
| `npm run security:poc-reruns`                  | [security-poc-reruns.mjs](../../../scripts/security-poc-reruns.mjs)             | Re-run audit PoCs for evidence.                     |

## Guides by purpose

| Area              | Guide                                            | Covers                                                                                              |
| ----------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Migrations        | [migration orchestration](migrations.md)         | `migrate.ts`, `db-migrations.ts`, SQL binding, target selection.                                    |
| Operations        | [operational tools](operations.md)               | Work-session sweep, preflight, scrub, security evidence, local MariaDB, MCP launch, auth allowlist. |
| Development data  | [development data](dev-data.md)                  | Canonical seed, legacy seed scripts, imports, super-admin SQL, verifiers.                           |
| Browser harness   | [E2E harness](e2e/README.md)                     | Run guards, grouped runtimes, safety checks, cleanup.                                               |
| CI helpers        | [testing helpers](testing/README.md)             | Scope selection, safe app logs, route-auth lint, migration contract tests.                          |
| Leads integration | [Leads integration](leads-integration/README.md) | Disposable target, migration cutovers, fixtures, scenario index.                                    |
| Payroll rollout   | [payroll](payroll/README.md)                     | Salary-use audit and backfill.                                                                      |
| Attendance bridge | [smartoffice-sync](smartoffice-sync/README.md)   | SQL Server poller, state, Windows task setup.                                                       |

Every tracked file directly in `scripts/` is named by one of these guides. The harness subfolders own their own README files.

## Boundaries and decisions

- The Accent migration runner is the only apply route. It adopts legacy Knex history without replay and rejects unknown layouts. See [migration orchestration](migrations.md).
- Before pending `20261217095914_salary_profile_hardening` executes, [payroll-hardening-preflight.ts](../../../scripts/payroll-hardening-preflight.ts) reads `employee_salary_profile` CHECK violations and duplicate normalized `employees` keys under the migration lock. It fails closed with object names and row/group counts only, before the first `ALTER`; it never repairs rows or rewrites the ledger. See [local database operations](../../agents/local-database.md#payroll-hardening-preflight).
- Integration and browser harnesses resolve a loopback disposable database. They pin every database branch and refuse operational names.
- Development seeds are not production tooling. `seed.ts` fails closed; several older seed scripts do not.
- Operational tools have different target rules. The stored rich-text scrub supports explicitly selected staging and production writes.
- The work-session sweep uses development credentials and never writes attendance or payroll figures.
- Read-only tools keep their transactions read-only or only SELECT. They still need valid credentials.

## Workarounds and traps

- `NODE_ENV` changes which `DEV_DB_*`, `STAGING_DB_*`, or `PROD_DB_*` pair a script uses. Check it before running any database script.
- Legacy scripts under `scripts/*.js` and `scripts/*.cjs` bypass current seed safety. Treat them as historical fixtures unless a guide names them as current.
- On Windows the development server owns a process tree. Harnesses use `taskkill /T /F`; killing the parent alone orphans the port and `.next/dev` lock.
- Migration folder names are ledger identity. A rename fails even when the SQL and timestamp stay the same.
- `scripts/testing/require-route-auth.ts` implements the authorization rule. Root [oxlint.config.ts](../../../oxlint.config.ts) and [package.json](../../../package.json) own the current plugin, allowlist, and suppression-check wiring; read those files for active commands.

## Related context

- [Coding standards](../../../CODING_STANDARDS.md) own implementation, security, data, and verification rules.
- [Local database operations](../../agents/local-database.md) owns instance setup and safe shell configuration.
- [Leads integration operator guide](../../app/leads/integration.md) owns scenario selection and cleanup for that suite.
- [Verification map](../../agents/verification-map.md) locates existing proof. It does not record a passing run.
- [ADR-0011](../../adr/0011-session-validation-in-proxy-and-handlers.md) and [ADR-0014](../../adr/0014-unauthenticated-endpoint-allowlist.md) own route authorization and public endpoints.
