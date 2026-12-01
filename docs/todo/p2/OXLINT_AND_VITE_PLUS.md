# Oxlint and Vite+ evaluation

**Status:** Deferred. The standalone Oxlint trial is in `../accent-oxlint` on branch `trial/oxlint`. ESLint remains the required CI check.

## Trial result

One sequential run on Windows with Node 24 and no lint cache. Both linters checked the same 1,167 files.

| Linter | Wall time | Warnings | Errors |
| ------ | --------: | -------: | -----: |
| ESLint |   65.58 s |      352 |      0 |
| Oxlint |    2.52 s |      370 |      3 |

Oxlint ran about 26× faster. It flagged three internal links that ESLint did not and reported 35 `purity` warnings versus ESLint’s 15. The trial did not run Accent’s `accent/require-route-auth` rule. The timing does not establish equivalent coverage.

## When we revisit

- Prefer standalone Oxlint for fast local feedback. Keep ESLint required until the replacement passes the existing per-method authorization cases and we review diagnostic differences.
- Consider [Vite+](https://viteplus.dev/guide) only if one CLI for linting, formatting, and tests is worth the migration. [`vp lint`](https://viteplus.dev/guide/lint) already uses Oxlint. Keep Next.js in charge of development and production builds.
- If we trial Vite+, start with a project-local install in the trial worktree. Compare [`vp fmt --check`](https://viteplus.dev/guide/fmt) with Prettier before switching formatters. Leave [`vp migrate`](https://viteplus.dev/guide/migrate), Vitest, and Git hooks out of that trial.
