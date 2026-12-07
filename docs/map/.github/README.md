# .github/

**Scope:** tracked workflow configuration under `.github/workflows/`.

The workflows separate execution, result aggregation, and review protection.
They do not establish repository settings or billing controls.

## Entry points

| File                                                                | Responsibility                                                                                         |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [checks.yml](../../../.github/workflows/checks.yml)                 | Classifies change scope, runs runtime checks, and reports the aggregate `verify` result.               |
| [test-integrity.yml](../../../.github/workflows/test-integrity.yml) | Requires review acknowledgement for protected verification changes, unless configured in observe mode. |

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

Test integrity uses `pull_request_target` without checking out or executing pull-request code.
It compares metadata and file contents through the API, including package-script changes.
Its base-branch execution boundary matters when changing the workflow itself.

## Related context

- [Testing and verification](../../../CODING_STANDARDS.md#testing-and-verification) owns runner, spending, review, and check requirements.
- [Scope and lint tooling](../scripts/README.md) locates the classifiers and route-auth checks.
- [Browser harness](../scripts/e2e/README.md) owns execution groups and runtime safety.
- [Browser journeys](../e2e/README.md) locates the maintained outcomes.

Required merge checks and a hard spending cap need separate administrator evidence.
