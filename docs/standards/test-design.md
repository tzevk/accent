# Test design

**Trigger: writing, changing, or reviewing tests.**

## Coverage and assertions

- Use the lowest layer that can prove the behavior. Use E2E for critical outcomes that depend on layers working together. A passing unit test does not prove a user journey works.
- Component tests render the real component with realistic payloads. Query by accessible role or label and assert observable behavior, such as accessible names, focus, and empty states. Do not fake route handlers or pin source text as proof.
- Route tests cover API contracts, status codes, and authorization decisions. Existing route suites may mock the database. Use real MariaDB integration for SQL behavior, constraints, migrations, transactions, and contention; mocked HTTP or database responses cannot prove those invariants.
- Cover critical browser journeys with independent specs. Include real sign-in and verify the result a person sees. Run the maintained suite in CI on every runtime PR. Do not add a browser case for every rule or edge case.
- Before writing a browser test, state the behavior and why a browser is needed. Keep one behavior per test. Select by role, label, or `data-testid`, not styling-sensitive selectors. Namespace data per run (`E2E-<issue>-<run>-<worker>`), track fixture records by primary key, and clean owned records in teardown, including failure paths.
- Assert visible UI state even when TanStack Query serves cached data. Await a response only when the action guarantees a request; arm that wait before the action. Test API contracts through explicit requests and independently read persisted database state when asserting persistence or financial integrity.
- Keep cold-start readiness and interaction budgets separate. Diagnose missing events before increasing a timeout or retry count. Preserve first-failure evidence; do not disable authentication, rate limits, or financial assertions to obtain green results.
- Move rule combinations to lower layers. Split browser specs by independent outcomes, not by screens or a fixed count.
- Do not serialize browser tests or disable parallelism to enforce ordering; combine dependent steps into one test. Do not use `page.waitForTimeout`; wait for a locator assertion or a guaranteed response.
- Never use hardcoded or shared test data. Do not commit route, page, or component tests that mock their own dependencies and only assert that the mock answered.
- Use property tests for rules that must hold across many inputs. State the invariant independently of the implementation. Keep the failing seed and path from `fast-check` so a failure is reproducible.
- Use differential tests for rewrites that must preserve behavior. Give the baseline and replacement the same inputs. Normalize only irrelevant differences. List approved behavior changes and test their new results explicitly. Use synthetic or sanitized fixtures, not live operational records.

## Existing suites

- Vitest suites live beside code under `src/**/*.test.*`. Harness contracts and safety helpers are tested under `scripts/e2e/**/*.test.ts`; native CI scope helpers live under `scripts/testing/**/*.test.ts`. Existing regression coverage includes money and payroll math, leave/date/week-off logic, statutory calculations, RBAC and authorization, sanitization, punch/time-present math, and report data aggregation. Extend coverage in kind; do not recreate deleted Attendance report page-decision suites from #288.
- Test local calendar boundaries in isolated processes with explicit `TZ`; developer machines and CI use different zones.
- Payroll API tests mock `@/utils/database` and dynamically import routes; mock-hoisting order matters, and DB mocks return `[rows, fields]`. Shared helpers live in `src/app/api/payroll/{test-perms,audit-rows}.ts`.
