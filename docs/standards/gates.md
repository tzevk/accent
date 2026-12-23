# Gates and CI

**Trigger: committing, pushing, or changing hooks, checks, CI, or build automation.**

## Commit gate

- **[enforced]** Husky runs `lint-staged` at pre-commit. Staged code runs `oxlint --fix`, the route-suppression check, then `oxfmt --write`.
- Staged JSON, CSS, and Markdown files run Oxfmt only. These file groups do not overlap.
- Keep tests, type checks, and production builds in the verification loop, not the commit hook.

## Local push gate

- **[enforced]** Husky runs `npm run lint` and `npm run test:affected` at pre-push and blocks the push if either fails. A push whose changed files are all documentation (`docs/**` or a root-level `*.md`) skips both, matching the CI documentation-only rule. The hook does not build. The integration owner still runs `npm run verify`, which adds the production build, once against the final candidate before pushing code, test, or build/CI changes ([verification ownership](verification.md#verification-ownership)). Database integration and browser suites remain CI-owned.
- `npm run lint` runs Oxlint over the covered tree, including the route-authorization rule.
- **[enforced]** A separate route-comment check rejects attempts to suppress the authorization rule, including file-wide directives Oxlint would otherwise honor. Pre-commit checks only supplied staged filenames.
- `npm run test:affected` runs `vitest run --since-last-run`. See [Vitest 5.1](https://vitest.dev/blog/vitest-5-1#run-only-affected-tests-with-since-last-run).
- A cold or cacheless run executes every test in the Vitest suite. A warm run executes tests whose recorded files changed, plus test files that failed last run.
- Records cover loaded dynamic imports, mocks, setup files, and snapshot files.
- Selection is experimental. It cannot see a new environment, mock, or config input that no earlier run recorded. It also trusts modification times, so a backdated file can be missed.
- Run `npm run test:unit` for dependency, config, or environment changes, and when cache invalidation is uncertain.
- Run the full `npm run lint` after changing lint tooling, custom rules, plugins, allowlists, or lint dependencies; it checks the current rule implementation.
- `npm run verify:full` is the optional full local diagnostic: full lint, all unit tests, and `build:prod`.
- `build:prod` sets `NODE_ENV=production`; plain `npm run build` fails prerender under the repository's development environment. Keep its type and client-bundling checks; standalone `tsc --noEmit` and staged filenames passed to `tsc` are not substitutes.
- Next.js 16 builds check TypeScript but do not run Oxlint. Keep the separate lint step, including the route-authorization rule, both locally and in CI.
- Local selection is not complete coverage. It does not prove HTTP, database, or browser behavior; select those focused checks separately.
- CI remains complete coverage: full lint, all unit tests, production build, MariaDB HTTP integration, and every browser shard. Its `verify` job is an aggregate status, not this local command.
- Full CI is final coverage, not proof from the local cache. Do not repeat a successful gate while its checked inputs remain unchanged.

## CI

- Keep lint (including the per-method API authorization rule), unit tests, production build, and the real-database `e2e` job enabled. Run all Playwright groups across independent standard runners, with one MariaDB 10.11 service per runner. Each group still owns its disposable database, app process, port, and cleanup. Run Leads authenticated HTTP integration once in the first shard. Local selection does not replace the full CI suite. Keep Vercel previews and deployment builds enabled. Verification changes still need human review; no automated label gate exists while `test-integrity.yml` is removed.
- Keep `e2e` as the browser matrix job id. Required merge checks are repository settings, not a property of workflow YAML. Verify those settings separately; report missing administrator access instead of claiming merges or deployments are gated.
- CI uses native path selection, not an inferred Nx project graph. Only PRs changing known root documentation or `docs/` may skip runtime checks. Source, tests, scripts, CI, dependencies, migrations, mixed changes, empty results, or unavailable comparison data select all checks. Deletions and renames must retain the old runtime path when classifying scope.
- Lint and unit checks give independent early feedback. Build and `e2e` start only after both pass. The first shard runs Playwright even if Leads fails; a final step then fails that shard. The `verify` job fails on failed, cancelled, missing, or unexpectedly skipped results. Only an explicitly classified documentation-only PR may skip runtime checks.
- Use standard GitHub-hosted Ubuntu runners for this public repository. Keep paid Actions usage at zero. If free execution is unavailable, block rather than select paid capacity. Workflow configuration alone does not prove a billing cap.
