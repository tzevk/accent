# e2e

**Scope:** the Playwright harness under `e2e/`. This guide covers wiring, proof boundaries and non-obvious traps. [e2e/README.md](../../../e2e/README.md) remains the canonical source for journey rules, maintained outcomes, runtime and selector policy; link it instead of copying it.

## Entry points

- [specs/](specs/README.md) — family routing and file-specific constraints for all maintained specs.
- [fixtures/](fixtures/README.md) — disposable seeds, identity rules and cleanup anchors.
- [support/](support/README.md) — base test, runtime reader, real sign-in and journey helpers.
- [support/salary-contention/](support/salary-contention/README.md) — browser-free salary transaction harness.
- [support/salary-contention/scenarios/](support/salary-contention/scenarios/README.md) — the six contention scenarios.

`npm run test:e2e` is the owned runtime. Every spec must be registered once in [groups.ts](../../../scripts/e2e/groups.ts); each group gets a fresh database and app server. See [Runtime](../../../e2e/README.md#runtime) for login budgets, sharding and artifacts.

## Wiring

- [support/test.ts](../../../e2e/support/test.ts) provides worker `runtime` and `db`, a per-test `namespace`, and an opt-in `salaryProfiles` fixture.
- [support/runtime.ts](../../../e2e/support/runtime.ts) parses orchestrator-published `E2E_*` values through `scripts/e2e/contracts.ts`; missing values fail closed. Its `mysql2` reader uses `dateStrings: true`.
- [fixtures/hooks.ts](../../../e2e/fixtures/hooks.ts) runs before the app starts and owns the shared `admin` role with only `payroll:read`.
- [support/auth.ts](../../../e2e/support/auth.ts) signs in through the real `/signin` form. There is no bypass.
- The worker `db` fixture is one connection, not a pool. Modules that need more sessions open their own and close them.

## Proof boundaries

- Seed prerequisites outside the browser. Act through the browser. Verify saved state through the independent reader.
- Use authenticated HTTP only for removed routes, route-level concurrency, request-created legacy rows, PDF fetch, or state that has no visible control.
- A reload or awaited fresh response proves persistence; TanStack Query and short-lived directory caches can otherwise satisfy a stale UI check.
- Keep tax/rounding in unit tests, authorization decisions at the API, and races against MariaDB. A browser test covers a visible permission or financial outcome only when that result matters to the user.
- Do not seed a super admin. Admin reuse is limited to hard role-code gates; extra grants go on that user, never into the shared role.
- `namespace` is test-scoped, but its value identifies the run and worker, not the individual test. Fixture helpers add distinguishing suffixes where needed. Cleanup tracks owned rows; database removal remains a backstop.

## Document and persistence evidence

- Downloads are checked by content, not extension: real PDFs for payslip/quotation, XLSX via `exceljs`, and attendance CSV. The specs guide records the one JSON payload named `.pdf`.
- Financial snapshots, journals, settlements and salary use rows are read directly from MariaDB.

## Traps

- Native `alert`/`confirm` freeze the renderer; accept them before reading a response body. Salary and leave editors use DOM dialogs instead, driven by roles.
- Prefetched document numbers can be replaced by a late StrictMode effect. Clear them at the point of action.
- Some page labels are not programmatically associated and some headers lack banner landmarks. Specs use visible label text and heading-scoped headers as local workarounds.
- IST and UTC formatting are intentional. The leave spec pins `timezoneId: 'UTC'`; work-period specs use `+05:30`.

## Related context

- [Canonical browser journey rules](../../../e2e/README.md)
- [Accent testing and verification standards](../../../CODING_STANDARDS.md#testing-and-verification)
- [Authorized local database debugging](../../../docs/agents/local-database.md#authorized-local-debugging)
- [Map home](../README.md)
- [Fixture inventory](fixtures/README.md)
- [Spec routing](specs/README.md)
- [Support modules](support/README.md)
