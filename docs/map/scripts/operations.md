# scripts — operational tools

**Scope:** tracked operational scripts directly under `scripts/`. Development seed scripts live in [development data](dev-data.md).

These tools support local databases, deploy checks, security evidence, session cleanup, and the route-auth allowlist. They are not application entry points.

## Files

| File                                                                                                  | Writes                               | Target safety                                                                                |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------- |
| [close-stale-work-sessions.mjs](../../../scripts/close-stale-work-sessions.mjs)                       | `user_work_sessions`, daily summary  | `DEV_DB_*` only; requires a database name.                                                   |
| [close-stale-work-sessions.task.xml](../../../scripts/close-stale-work-sessions.task.xml)             | Task Scheduler definition            | Placeholders filled by the setup script.                                                     |
| [setup-close-stale-work-sessions-task.bat](../../../scripts/setup-close-stale-work-sessions-task.bat) | Scheduler registration               | Refuses a missing `.env`, node, or template.                                                 |
| [audit-account-links.ts](../../../scripts/audit-account-links.ts)                                     | Nothing                              | Explicit `--environment development` or `--environment production`.                          |
| [predeploy-check.mjs](../../../scripts/predeploy-check.mjs)                                           | Optional artifact                    | Explicit `--target` (`dev`, `staging`, or `prod`); SELECT only.                              |
| [scrub-stored-html.mjs](../../../scripts/scrub-stored-html.mjs)                                       | Rich-text columns with `--apply`     | `--target` accepts `dev`, `staging`, or `prod`; defaults to `dev`. Dry-run unless `--apply`. |
| [security-poc-reruns.mjs](../../../scripts/security-poc-reruns.mjs)                                   | `artifacts/security-poc-reruns.json` | Runs a local production server; skips when prerequisites are absent.                         |
| [local-db.ps1](../../../scripts/local-db.ps1)                                                         | Local MariaDB process and data       | Current-user instance on `127.0.0.1:33369`.                                                  |
| [mcp-mysql.mjs](../../../scripts/mcp-mysql.mjs)                                                       | Nothing directly                     | Launches a read-only MCP server.                                                             |
| [route-auth-allowlist.json](../../../scripts/route-auth-allowlist.json)                               | Nothing                              | Per-method public or forwarder exceptions.                                                   |

## Work-session sweep

A browser that never signs out leaves `user_work_sessions.status = 'active'` forever. The sweep selects sessions whose presence signal is older than 10 minutes. It uses `last_active_seen`, then `last_seen`, so an idle tab's heartbeat cannot hold a session open. A user with no presence row is silent by the presence rule; that session is stamped at the moment of the sweep.

`endUserSession(userId, { endSource: 'sweep', endedAt, refreshWorkDates: 'all' })` performs the close. It is the same path logout uses. The sweep writes session end, duration, status, and `end_source = 'sweep'`. It never writes attendance, attendance cells, or payroll. The script closes the shared pool because the close path opens it and would otherwise keep the process alive.

The task repeats every five minutes, uses `IgnoreNew`, and has a five-minute execution limit. The batch file can register it as SYSTEM (no `<LogonType>`, SID `S-1-5-18`) or with `/user` (`DOMAIN\User` + `InteractiveToken`). It substitutes node, script, directory, and principal tokens, then runs one real pass. `Last Result 0` means the pass ran; `1` means run the script by hand; `267009` means a pass is still running.

## Account-link audit

The CLI requires `--environment development` or `--environment production`. It resolves `DEV_DB_*` or `PROD_DB_*` plus shared `DB_HOST`/`DB_PORT`, opens `START TRANSACTION READ ONLY`, and calls `auditAccountLinks` from `src/utils/account-link-audit.ts`. It rolls back and prints JSON. Driver errors are suppressed unless the message is a known safe validation message.

## Deploy preflight

The preflight covers six document-number columns: `quotations`, `payment_entries`, `project_invoices`, `project_quotations`, `outgoing_purchase_orders`, and `leads`. It reports duplicate active values, table row and size estimates, connection headroom, and role/user grant gaps. Duplicate groups are blockers. Coverage unions each role's permissions with each user's personal permissions.

The report is SELECT-only. `--artifact` writes the full JSON; without it the tool prints a verdict. A production target without TLS warns. The connection warning assumes each app instance needs five app-pool connections plus two proxy-pool connections.

## Stored rich-text scrub

The scrub re-applies `sanitizeRichText` to stored HTML and selected JSON leaves. It targets proposal, project, quotation, project-quotation, and retained message columns, including 16 annexure columns and `description` in JSON rows. It leaves soft-deleted rows untouched and performs no DDL.

Dry-run is the default. `--apply` uses compare-and-swap on the exact read value; a row edited after the read is skipped, not overwritten. `--backup` writes the before/after rows. `--artifact` records the summary. A failed update increments a failure count and sets a non-zero exit code. MariaDB reports JSON columns as text, so the connection requests raw strings.

## Security evidence

The PoC rerun needs `piolium/findings` and `.next/BUILD_ID`. When either is missing it prints how to obtain the bundle and exits 0 without an artifact. Otherwise it starts `next start` on port 3122 with `DEV_DB_*` copied onto `PROD_DB_*`, then runs the C1, C2, and H1 PoCs. It records static lint, the route-suppression scanner, PoC status, a redacted summary, and the server-log tail.

If the route-suppression scanner cannot run, the recorded command fails; treat that as an environment gap, not proof from the script.

## Local database and MCP

`local-db.ps1` controls one MariaDB 10.11 instance under `%LOCALAPPDATA%\AccentMariaDB` on port 33369. It starts a hidden background process, waits up to 45 seconds, and stops with `mariadb-admin shutdown` before forcing the PID. It needs no administrator rights.

`mcp-mysql.mjs` loads `.env`, maps the active `DEV_DB_*`, `STAGING_DB_*`, or `PROD_DB_*` pair to `MYSQL_*`, and forwards stdio to `@benborla29/mcp-server-mysql`. It deliberately leaves the insert, update, and delete permission flags unset, so the server is read-only. A missing password or database exits before launch.

## Route-auth allowlist

The allowlist is the only supported exception to the per-method route guard. Each entry names an exact route path, one or more literal methods, and a nonempty reason. `*` is not a method. Thin forwarders are allowed only when their target guards each method. Public endpoints are the exact ADR-0014 set plus the attendance webhook and cron caller, which authenticate by shared secret.

Inline disable comments are not exceptions. The rule reports next-line directives it can see and throws on block or same-line directives, but engine suppression can still hide a block directive. The canonical policy and the separate suppression check own that limit; API tests still own the actual 401/403 and unchanged-data assertions.

## Related context

- [Authentication and security](../../../CODING_STANDARDS.md#authentication-and-security) owns guards, rate limits, and public access.
- [Local database operations](../../agents/local-database.md) owns instance and shell setup.
- [ADR-0011](../../adr/0011-session-validation-in-proxy-and-handlers.md), [ADR-0012](../../adr/0012-rich-text-trust-boundary.md), [ADR-0013](../../adr/0013-rate-limit-identity-and-store.md), [ADR-0014](../../adr/0014-unauthenticated-endpoint-allowlist.md), and [ADR-0033](../../adr/0033-presence-silence-counted-from-activity-evidence.md) own the boundaries above.
- [Work session close](../../../src/utils/work-session-close.js) and [account-link audit](../../../src/utils/account-link-audit.ts) are the shared implementations.
