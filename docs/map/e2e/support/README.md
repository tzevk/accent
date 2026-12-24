# e2e/support

**Scope:** the Playwright base test, runtime reader, real sign-in helper and journey-specific support modules. These files own mechanics and independent assertions; they do not replace the business sequence in a spec.

## Files

| File                                                                                   | Role                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [test.ts](../../../../e2e/support/test.ts)                                             | The only supported Playwright entry point. Adds worker `runtime` and `db`, per-test `namespace`, and an opt-in `salaryProfiles` fixture                         |
| [runtime.ts](../../../../e2e/support/runtime.ts)                                       | Parses the orchestrator-published `E2E_*` environment and opens an independent `mysql2` connection with `dateStrings: true`                                     |
| [auth.ts](../../../../e2e/support/auth.ts)                                             | Fills the real `/signin` form and waits for `/admin/dashboard` or `/user/dashboard`; there is no bypass                                                         |
| [pdf.ts](../../../../e2e/support/pdf.ts)                                               | Per-page text, size and horizontal text extent of a printed PDF, read with `pdfjs-dist`                                                                         |
| [payroll-review-journey.ts](../../../../e2e/support/payroll-review-journey.ts)         | Typed company-sheet projection assertions, column lookup, frozen identity-column layout, slip document text and a payroll-write request guard                   |
| [salary-profile-journey.ts](../../../../e2e/support/salary-profile-journey.ts)         | Salary directory/editor journey mechanics, command settle barrier, stale-editor conflict, generation, dirty-navigation proof and independent state expectations |
| [payroll-generation-journey.ts](../../../../e2e/support/payroll-generation-journey.ts) | Signed-in generation/regeneration posts, concurrent retries and readiness reads for the #510 draft journey                                                      |
| [payroll-operations-journey.ts](../../../../e2e/support/payroll-operations-journey.ts) | Stored-slip assertions for the run/payslip journeys: authored money columns plus the complete version-1 calculation snapshot and its seeded time evidence       |

## Base test and runtime

[test.ts](../../../../e2e/support/test.ts) creates:

- `runtime`, worker-scoped, from `parseE2ERuntime()`. Missing `E2E_*` values fail closed.
- `db`, worker-scoped, an independent `mysql2` connection closed after the worker.
- `namespace`, derived as `E2E-<issue>-<run>-<worker>` through `fixtureNamespace`.
- `salaryProfiles`, seeded and cleaned per test only when the test requests it, so read-only financial specs do not pay for write-capable ownership.

[test.ts](../../../../e2e/support/test.ts) re-exports `expect`; specs import both `test` and `expect` from here, not from `@playwright/test`. The runtime parser and `fitIdentifier` live in [scripts/e2e/contracts.ts](../../../../scripts/e2e/contracts.ts).

The `db` fixture is one connection, not a pool. Salary readers keep queries sequential. A module that needs additional sessions opens them through `connectFixtureReader` or a contention helper and closes them itself.

## Journey helpers

[payroll-review-journey.ts](../../../../e2e/support/payroll-review-journey.ts) turns a company-sheet projection into typed assertions:

- numeric cells must be a recorded number, not a blank or default;
- current attendance buckets must equal authored values while the slip snapshot differs;
- frozen Employee Code/Name columns keep their offset and NET SAL stays inside the scroll viewport;
- the slip document is identified by its URL, heading, month text and plain two-decimal amounts;
- `guardPayrollWrites` records any non-GET `/api/payroll` request after sign-in.

[salary-profile-journey.ts](../../../../e2e/support/salary-profile-journey.ts) owns the salary lifecycle mechanics:

- tracks directory query combinations already fetched, because a 30-second cache can render without a request;
- dismisses the one-per-session Activity Update dialog before workspace interaction;
- refreshes the editor session because the proxy API budget is per session and this journey is denser than a human session;
- saves a command only after proving the follow-up timeline read carries the returned version, so the next click cannot send a stale expected version;
- opens a second page for a real stale-editor 409;
- posts the documented single-employee generation request, then reopens Payroll Run to prove the visible slip;
- proves the dirty guard twice: Browser Back uses the in-app Stay/Discard dialog, an in-app link uses one native `confirm`;
- captures desktop/mobile screenshots under `runtime.artifactsDir` and asserts reading order plus no horizontal overflow;
- supplies the exact persisted-state expectations used by `salary-profiles.spec.ts` and `salary-profile-access.spec.ts`.

[payroll-operations-journey.ts](../../../../e2e/support/payroll-operations-journey.ts) supplies the persisted-slip expectation shared by `payroll-run.spec.ts` and `employee-payslip.spec.ts`: the recorded columns keep the authored money and payment state, and the version-1 snapshot carries the authored terms, statutory money and totals with one time-evidence day per fixture-month day. Fingerprint hashes are shape-checked, never pinned as literals.

These helpers import production seams directly for command semantics (`@/lib/salary-profile-commands`, `@/lib/salary-profile-store`, `@/lib/salary-write-isolation`). They do not reimplement salary pricing or locking. The browser still calls the real routes.

## Boundaries

- Seed through fixtures, act through the browser, and verify with the independent connection.
- A helper may wait for a specific API response, but the final proof must be a visible result, a saved row, or both.
- No helper starts a server, seeds a database outside the fixture contract, or authenticates outside `/signin`.
- Screenshots and traces are evidence, not assertions, except where bounding boxes or overflow values are measured.
- Do not swallow a write violation to make a read-only journey pass.

## Workarounds and traps

- The dev server compiles routes on first visit. Specs raise the wall-clock budget; helpers do not weaken assertions for it.
- Native dialogs block the renderer. Resolve the dialog before awaiting a response body that depends on the unblocked page.
- Salary helper outcomes distinguish command classification (server date) from editor classification (as-of date). The fixture months are in the future, so the same row is "scheduled" to the command and "current" to the editor.
- Read-only salary checks compare every owned table before and after; an empty diff is the proof.
- The request guard attaches after sign-in so the login POST is not misreported; `stop()` is needed before intentional writes later in a test.
- The payroll projection is a read model. Do not recompute its totals in the helper.

## Related context

- [Canonical browser journey rules](../../../../e2e/README.md)
- [e2e root map](../README.md)
- [Fixture inventory](../fixtures/README.md)
- [Spec inventory](../specs/README.md)
- [Salary contention harness](salary-contention/README.md)
