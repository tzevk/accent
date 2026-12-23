# Testing and verification

**Trigger: implementing, reviewing, or verifying code; changing tests, checks, CI, or build automation.**

Before reviewing a diff or choosing checks, read [reliability checks](../agents/reliability-checks.md) and run only the rows whose trigger matches.

Use the [verification map](../agents/verification-map.md) to find existing proof for an Accent feature.

Read further only when the task needs it:

- **Pushing, or changing hooks, CI, or build commands:** [gates and CI](gates.md).
- **Writing or changing tests:** [test design](test-design.md).
- **Writing, running, or debugging browser tests:** [owned browser runtime](browser-tests.md).

## Test layers

- `npm run test:unit` runs the existing Vitest logic, component, mocked route-contract, and harness suites. Pass a file or test-name filter for focused feedback. `npm test -- <test-file> --watch` remains the interactive loop.
- `npm run test:integration` runs the existing authenticated HTTP scenarios against an owned disposable MariaDB database. Use the [leads integration guide](../app/leads/integration.md) for scenario selection and cleanup.
- `npm run test:e2e` runs the maintained browser suites in GitHub Actions. Local execution remains an explicitly authorized debugging exception.

## Development loop

- Before editing, name the result a person or API caller must observe. Pick the fastest check that can fail when that result is wrong. Follow [verification ownership](verification.md#verification-ownership) before starting broad checks.
- Match the Node version declared in `package.json` and CI. Check installed CLI help before using unfamiliar test flags.
- `next dev` does not reuse the Turbopack disk cache. It served an old stylesheet with new theme controls. Production build caching stays enabled.
- While editing, run an explicit Vitest file or named test. Use `npm test -- <test-file> --watch` interactively, or `npm run test:unit -- <test-file>` for one-shot feedback. Run installed Oxlint on changed source files rather than repeatedly linting the repository.
- Use `npm run test:affected` or `npm test -- related <source-file> --run` as selection aids. Neither proves effects through HTTP, migrations, or runtime configuration; select those integration checks explicitly.
- Run Oxlint on the changed route files, or `npm run lint` for the whole covered tree, for fast feedback while changing API routes or authorization rules. Authorization is part of lint, not a separate command.
- Run the changed path on the real app when a change crosses the browser, HTTP, or database boundary. Check the result, not just startup or a passing build. Use the owned test runtime. For browser journeys, follow [CI-owned browser verification](browser-tests.md).
- Treat a test that passes only on retry as flaky. Preserve the first failure and investigate it. Do not add sleeps, skips, or retries to obtain a pass.
- After a failure, inspect the first actionable error, trace, and owned server output. Classify the cause as application, fixture, or environment before rerunning.
- If the same check fails after three fix-and-rerun rounds, stop and report the command, the first actionable error, and what changed on each attempt. Do not start a fourth blind attempt; a human decides the next step.
- Record the expected and observed result, command or CI run, tested revision, and gaps. For a browser failure, name the failed action and link its trace or screenshot when available.
- Stamp the final commit with the evidence, for example `Verified: npm run verify` or `Verified: npm run test:unit -- <file>`. Use `Verified: none` when no runtime check ran. Record why and name any missing runtime proof.

## Verification ownership

- **Implementation workers:** run focused checks for their changes. Do not independently run `npm run verify`, `npm run verify:full`, production builds, or unrelated suites during iteration. Browser execution requires explicit runtime ownership.
- **Reviewer:** use one review owner per change. Review a fixed revision against the base branch's verification rules. Cite the triggering diff and risk. Later rounds revisit earlier findings and changed inputs. Distinguish merge blockers from pre-existing issues and suggestions. A protected verification change needs human review in the pull request.
- **Integration owner:** the main agent owns integration unless another agent is explicitly assigned. For code, test, or build/CI changes, run `npm run verify` against the final candidate before pushing. This is one shared gate, not one gate per worker or commit. Follow the [local push gate](gates.md#local-push-gate) for dependency, config, environment, or lint-tooling changes.
- Successful gate evidence remains valid only while its checked inputs remain unchanged. Rerun affected focused checks after fixes, then complete the required gate against the final candidate. Do not repeat a successful unchanged gate for handoffs or status reports.
- **Documentation-only changes:** check affected links, anchors, and formatting. Skip `npm run verify`, application builds, databases, and browser suites unless the task explicitly requires runtime proof.
