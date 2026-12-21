# scripts/e2e

**Scope:** the tracked Node orchestrator for the Playwright browser suite. The specs and fixture hooks live under `e2e/` and are owned by their own map guide.

The harness creates one disposable MariaDB database and one owned Next server per invocation or group. It never attaches to an existing server or database.

## Files

| File                                                                         | Responsibility                                                                                        |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [cli.ts](../../../../scripts/e2e/cli.ts)                                     | Parses invocation, chooses grouped or single runs, reports outcomes.                                  |
| [invocation.ts](../../../../scripts/e2e/invocation.ts)                       | Rejects unauthorized local runs and strips `--local-run-reason`.                                      |
| [contracts.ts](../../../../scripts/e2e/contracts.ts)                         | Run ids, tags, database names, runtime parsing, version guard.                                        |
| [safety.ts](../../../../scripts/e2e/safety.ts)                               | Reuses the integration safety resolver, checks MariaDB and locks, owns the app port and lock cleanup. |
| [environment.ts](../../../../scripts/e2e/environment.ts)                     | Creates, migrates, seeds, starts, verifies, and tears down the runtime.                               |
| [groups.ts](../../../../scripts/e2e/groups.ts)                               | Explicit full-suite groups, login budget, coverage, shards.                                           |
| [summary-reporter.ts](../../../../scripts/e2e/summary-reporter.ts)           | Writes a redacted Playwright job summary.                                                             |
| [contracts.test.ts](../../../../scripts/e2e/contracts.test.ts)               | Pure contract tests.                                                                                  |
| [invocation.test.ts](../../../../scripts/e2e/invocation.test.ts)             | Run-authorization tests.                                                                              |
| [safety.test.ts](../../../../scripts/e2e/safety.test.ts)                     | Disposable-target tests.                                                                              |
| [groups.test.ts](../../../../scripts/e2e/groups.test.ts)                     | Budget, coverage, and shard tests.                                                                    |
| [summary-reporter.test.ts](../../../../scripts/e2e/summary-reporter.test.ts) | Redaction and summary tests.                                                                          |

## Invocation guard

`npm run test:e2e` is the only supported entry. A local run must pass `--local-run-reason "<reason>"`, including UI mode. `CI=true` alone does not authorize a run; only the literal `GITHUB_ACTIONS=true` does. Duplicate, blank, and option-consuming reasons are rejected. The flag never reaches Playwright.

With no positional spec path and no selector or interactive flag, the CLI runs the grouped full suite. Paths, `--grep`, `--last-failed`, `--only-changed`, `--shard`, `--ui`, `--debug`, and `--list` keep the single-harness focused path. Non-selector options such as `--workers=1` are forwarded to every group.

`E2E_GROUP_SHARD` is accepted only in GitHub Actions and only for the grouped path.

## Database and app ownership

The harness resolves `INTEGRATION_DB_*` through `scripts/leads-integration/support.ts`. The host must be loopback, the name must contain `integration`, and operational or branch database names are refused. A fresh name is `base_e2e_<runId>`, shortened while preserving the token.

Setup order:

1. Resolve and validate the disposable target.
2. Refuse a non-MariaDB-10.11 server.
3. Refuse an existing `.next/dev/lock` or `.next/lock`.
4. Take an OS-assigned loopback port, or refuse a busy `E2E_PORT`.
5. `CREATE DATABASE` and fail if it already exists.
6. Apply the full migration catalog and verify zero pending.
7. Load `e2e/fixtures/hooks.ts` when present; call its `seed(context)`.
8. Start `next dev` on loopback, wait for `/api/health`.
9. Insert a throwaway user in the disposable database and log in through the real `/api/login` route. A successful response proves the app is not using an inherited database.

Every app and migration branch variable is pinned. `DATABASE_URL` and `DB_SSL_CA_PATH` are removed from the child environment.

Cleanup calls fixture `cleanup` when exported, stops the server tree, removes the dev lock only when its PID or URL belongs to this run, closes the reader, and drops the database. On Windows it uses `taskkill /PID <pid> /T /F`. A failed drop fails the run.

## Login budget

`src/proxy.ts` allows ten real login requests per fixed auth window. The harness spends one on the startup probe and CI retries a failed test once. Therefore a group may plan at most four first-attempt browser logins. The #528 `external-team-members` journey has its own group with three planned logins; `work-period-contention` was raised to four for its External Team Member cases.

The group list is explicit and ordered. Every discovered spec must appear exactly once; a new spec, a stale entry, a duplicate, or an over-budget group fails before startup. Groups are not split across shards. Shard selection alternates direction to spread early and late groups. The `external-team-members` group owns only `external-team-members.spec.ts` and its fixture seeds; the existing `work-period-contention` group owns the browser-free External Team Member lock checks.

## Reporting

Each group runs after an earlier group fails; an interrupt stops the remaining groups. Startup, test, and cleanup failures are reported separately. The CLI exits 1 when any group fails, is interrupted, or does not complete.

The Playwright reporter appends Markdown only for failures, flakes, or a non-passing global result. It keeps the error class or matcher name, never the message body, URL, or app data. It caps detail rows at 20 and lists hard failures before flakes.

## Workarounds and traps

- The run id is UTC plus a random hex suffix. Database names must stay under 64 characters and keep `integration`; a separate fitter adds a short hash when a fixture identifier is too long.
- The safety resolver rejects `prod`, `stag`, `accent_crm_dev`, `_dev_`, and `crmaccent` names even when they also contain `integration`.
- `parseE2ERuntime` fails closed when any required `E2E_*` variable is missing, so a bare Playwright command cannot run against an inherited database.
- The harness never kills an unowned process and never removes an unowned lock.
- The pure tests prove parsing and planning. They do not prove a browser run or a live cleanup.

## Related context

- [Owned browser runtime](../../../../CODING_STANDARDS.md#owned-browser-runtime) owns routine CI, local authorization, and evidence rules.
- [Tests and fixtures](../../../../e2e/) holds the specs, fixtures, support code, and artifacts contract.
- [Local database operations](../../../agents/local-database.md) owns the local instance and shell setup.
- [CI workflows](../../.github/README.md) owns the workflow matrix and job boundaries.
