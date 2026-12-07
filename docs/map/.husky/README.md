# .husky/

**Scope:** the tracked pre-commit and pre-push hooks.

[pre-commit](../../../.husky/pre-commit) delegates to `lint-staged`.
The actual file groups and commands live in [package.json](../../../package.json), not in the hook.

[pre-push](../../../.husky/pre-push) delegates to `npm run verify` and blocks a push when verification fails.

## Boundaries and decisions

Pre-commit prepares staged content only. Pre-push runs lint, affected tests, and the production build.
Database integration and browser suites remain CI-owned.
Follow the [commit gate](../../../CODING_STANDARDS.md#commit-gate), [local push gate](../../../CODING_STANDARDS.md#local-push-gate), and [verification ownership](../../../CODING_STANDARDS.md#verification-ownership).
Change the manifest when adjusting staged commands; change the hook only when its delegation changes.
