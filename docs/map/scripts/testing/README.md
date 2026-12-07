# scripts/testing

**Scope:** tracked CI and lint helpers under `scripts/testing/`.

These files select runtime suites, keep CI logs safe, and prove the route-authorization rule and migration adoption contracts.

## Files

| File                                                                                             | Responsibility                                       |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| [change-scope.ts](../../../../scripts/testing/change-scope.ts)                                   | Pure documentation-only classifier.                  |
| [change-scope.test.ts](../../../../scripts/testing/change-scope.test.ts)                         | Classifier cases.                                    |
| [ci-scope.ts](../../../../scripts/testing/ci-scope.ts)                                           | Git diff adapter for the Checks workflow.            |
| [ci-app-log.ts](../../../../scripts/testing/ci-app-log.ts)                                       | Spawns a child and keeps only safe diagnostic lines. |
| [ci-app-log.test.ts](../../../../scripts/testing/ci-app-log.test.ts)                             | Redaction and spawn-error tests.                     |
| [require-route-auth.ts](../../../../scripts/testing/require-route-auth.ts)                       | Per-method API authorization Oxlint rule.            |
| [require-route-auth.test.ts](../../../../scripts/testing/require-route-auth.test.ts)             | RuleTester and directive tests.                      |
| [oxlint-plugin-accent.ts](../../../../scripts/testing/oxlint-plugin-accent.ts)                   | Local plugin exposing the rule as `accent`.          |
| [check-route-suppressions.ts](../../../../scripts/testing/check-route-suppressions.ts)           | Independent comment gate for route modules.          |
| [check-route-suppressions.test.ts](../../../../scripts/testing/check-route-suppressions.test.ts) | Parser-exclusion and scanner-scope tests.            |
| [db-migrations.test.ts](../../../../scripts/testing/db-migrations.test.ts)                       | Legacy adoption and ledger-hash tests.               |

## Documentation-only selection

`classifyTestScope(files)` never reads the environment, filesystem, or Git. Only a nonempty list made entirely of known documentation paths skips runtime checks.

Documentation paths are the four root documents (`AGENTS.md`, `CODING_STANDARDS.md`, `GLOSSARY.md`, `README.md`) and any nonempty path under `docs/`. Everything else keeps runtime checks. That includes nested README files, unknown root Markdown such as `PRODUCT.md`, configuration, scripts, migrations, and `.github`.

Paths are compared verbatim. `./docs/README.md`, `Docs/README.md`, `docs-old/`, and `docs` itself are not documentation. An empty list selects runtime checks because it proves nothing.

`ci-scope.ts` classifies only pull requests. The Checks workflow short-circuits every other event to runtime checks. It copies `ci-scope.ts` and `change-scope.ts` from the PR base commit and runs those, so a PR cannot change the classifier to exempt itself. A failed copy selects all checks.

A missing event, invalid `CI_BASE_SHA`/`CI_HEAD_SHA`, missing Git, or failed diff selects all checks. The diff uses `--name-only --no-renames -z`, so a move out of `src/` reports the deleted source path. It caps output at 32 MiB. The script prints the reason and changed paths, and appends `runtime=<bool>` to `GITHUB_OUTPUT` when present. A failed output write returns 1.

## Safe app diagnostics

`spawnWithAppLog(command, args, options, logFile)` uses inherited stdio when no log file is given. With a file, it pipes stdout and stderr and writes only recognized lines with a timestamp.

| Recognized input                              | Written form                                                         |
| --------------------------------------------- | -------------------------------------------------------------------- |
| Next request line                             | Method, `API` or `page`, status, elapsed, optional timing breakdown. |
| `[RBAC] DENIED:`                              | `Permission denied`.                                                 |
| Known error class or work-period save failure | `Application error: <class>`.                                        |
| Fixed database or network code                | `Database error: <code>`.                                            |
| Anything else                                 | Dropped.                                                             |

The database-code list is an allowlist. A forged or unknown code never reaches the file. The child's stderr and stdout are both consumed, and the file descriptor closes on child close. A spawn error is preserved for the caller.

## Route authorization rule

Root [oxlint.config.ts](../../../../oxlint.config.ts) registers the `accent` plugin and reads the method allowlist. [oxlint-plugin-accent.ts](../../../../scripts/testing/oxlint-plugin-accent.ts) is that plugin: it exposes `require-route-auth` under `accent`. Root [package.json](../../../../package.json) runs Oxlint and the separate `scripts/testing/check-route-suppressions.ts` entry point in `lint` and lint-staged. Read those files for the active wiring.

When invoked, the rule inspects every exported `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, and `OPTIONS` handler in `src/app/api/**/route.{js,ts}`. It parses syntax; comments and source text prove nothing.

An approved guard is `getCurrentUser`, `getServerAuth`, `ensurePermission`, `requireProjectAccess`, or `resolveProjectAccess`. Import aliases count. A module-local or handler-local helper counts only when the handler calls it. An immediately invoked function is part of the handler path. A member call counts by property name.

A bare guard reference, an import, an unused nested function, or a guard in an uncalled function does not count. A re-export from another module cannot be verified and fails unless its method is allowlisted. A wildcard re-export always reports.

The allowlist matches the repository path or a suffix of it, and only literal method names. `*` is not a method. The only supported exception is a nonblank-reason, literal-method allowlist entry. The rule attempts to prove a guard call exists on the handler path; API tests still own the 401/403 and unchanged-data assertions.

For inline directives, the rule reports detectable next-line disables and throws on block or same-line directives it can see. A block directive can still suppress the rule's diagnostics because the engine applies suppression. The canonical policy is [Authentication and security](../../../../CODING_STANDARDS.md#authentication-and-security): inline disables are forbidden as exceptions, but this is policy plus the independent suppression check, not a mechanical rule-only block.

`check-route-suppressions.ts` is that independent gate. It reads comments through the TypeScript parser, so strings, regex literals, and template text do not match. It finds real block comments inside a template substitution or an otherwise empty block. With explicit file arguments it checks only route modules among them; with no arguments it discovers every `route.js|ts` under `src/app/api`. It shares `directiveTargetsRule` and the rule id with the rule, prints each file, line, and column, and exits 1 when a forbidden directive survives. `check-route-suppressions.test.ts` proves those scopes; it does not prove a repository-wide run.

## Migration contract tests

`db-migrations.test.ts` supplies a fake MySQL connection and the real manifest. It accepts a canonical prefix, the known complete production permutation, and the known 67-row test ledger. It rejects other gaps, permutations, duplicates, unknown rows, and noncanonical Drizzle hashes. The tests read real translated source bytes for the first hash.

They prove ledger classification, not a live migration. See [migration orchestration](../migrations.md).

## Related context

- [Testing and verification](../../../../CODING_STANDARDS.md#testing-and-verification) owns local selection and CI coverage rules.
- [CI workflows](../../.github/README.md) owns workflow triggers and protected paths.
- [Route allowlist](../operations.md#route-auth-allowlist) describes the exception file.
- [Root tooling](../../configuration.md) owns the Oxlint and Oxfmt configuration.
