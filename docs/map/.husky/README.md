# .husky/

**Scope:** the tracked pre-commit and pre-push hooks.

[pre-commit](../../../.husky/pre-commit) delegates to `lint-staged`.
The actual file groups and commands live in [package.json](../../../package.json), not in the hook.

[pre-push](../../../.husky/pre-push) runs `npm run lint` and `npm run test:affected` and blocks a push when either fails. Documentation-only pushes skip both. The production build runs in CI.

## Boundaries and decisions

Pre-commit prepares staged content only. Pre-push runs lint and affected tests; the production build stays in CI.
Database integration and browser suites remain CI-owned.
Follow the [commit gate](../../../CODING_STANDARDS.md#commit-gate), [local push gate](../../../CODING_STANDARDS.md#local-push-gate), and [verification ownership](../../../CODING_STANDARDS.md#verification-ownership).
Change the manifest when adjusting staged commands; change the hook only when its delegation changes.
