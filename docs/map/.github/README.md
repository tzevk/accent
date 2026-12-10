# .github/

**Scope:** tracked workflow configuration under `.github/workflows/`.

The workflows separate execution, result aggregation, and review protection.
They do not establish repository settings or billing controls.

## Entry points

| File                                                | Responsibility                                                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [checks.yml](../../../.github/workflows/checks.yml) | Classifies change scope, runs runtime checks, and reports the aggregate `verify` result. |

## Boundaries and decisions

- The scope job reads the base revision's classifier. A proposed classifier change cannot exempt itself.
- Unknown comparison data selects runtime checks. Documentation-only pull requests can skip them; integration-branch pushes cannot.
- Lint and unit tests run independently. Build and browser jobs depend on both.
- The browser matrix gives each runner its own MariaDB service. Groups still own disposable databases and app processes.
- Only the first shard runs Leads HTTP integration. Its tolerated step failure allows browser execution before failing the shard.
- The aggregate job validates known scope and every expected result. Missing, cancelled, or unexpected results cannot become success.

## Workarounds and traps

The aggregate job does not check out source. It declares Node directly instead of reading `.node-version`.
Keep that declaration aligned when changing the shared runtime.

Passing browser retries can retain first-failure traces. The workflow stages only the matched sanitized app diagnostics beside those traces.
Failure artifacts follow a separate upload path. Artifacts are evidence, not source inputs.

`test-integrity.yml` was removed on 2026-12-08 because its runs failed at startup. Protected verification changes now rely on manual review only; restore a base-owned gate only after it starts cleanly and a maintainer enables blocking.

## Related context

- [Testing and verification](../../../CODING_STANDARDS.md#testing-and-verification) owns runner, spending, review, and check requirements.
- [Scope and lint tooling](../scripts/README.md) locates the classifiers and route-auth checks.
- [Browser harness](../scripts/e2e/README.md) owns execution groups and runtime safety.
- [Browser journeys](../e2e/README.md) locates the maintained outcomes.

Required merge checks and a hard spending cap need separate administrator evidence.
