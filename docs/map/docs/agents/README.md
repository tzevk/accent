# docs/agents/

**Scope:** contributor workflow documents that tell an agent where context lives and which check to run.

These files are operational instructions, not product decisions. The enforceable rules stay in [CODING_STANDARDS.md](../../../../CODING_STANDARDS.md); these guides select and orient them.

## Entry points

| Guide                                                                  | Use it for                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [domain.md](../../../../docs/agents/domain.md)                         | Read the glossary and relevant ADRs before exploring; flag contradictions instead of overriding them. Expects a single root context; a `GLOSSARY-MAP.md` would switch to per-context glossaries. |
| [issue-tracker.md](../../../../docs/agents/issue-tracker.md)           | GitHub issues via `gh`. PRs are not a request surface. Includes wayfinding maps, native dependencies, and the claim/close sequence.                                                              |
| [triage-labels.md](../../../../docs/agents/triage-labels.md)           | Maps five skill roles to the tracker's label strings.                                                                                                                                            |
| [local-database.md](../../../../docs/agents/local-database.md)         | Local MariaDB, migration authoring, the Leads integration harness, and authorized Playwright debugging.                                                                                          |
| [reliability-checks.md](../../../../docs/agents/reliability-checks.md) | Diff-triggered checks, usually three to ten rows, each backed by an incident or repeated PR miss.                                                                                                |
| [verification-map.md](../../../../docs/agents/verification-map.md)     | Finds maintained proof for an outcome. Rows describe coverage, not a recorded run.                                                                                                               |

## Boundaries and decisions

- [Local database](../../../../docs/agents/local-database.md) owns the loopback-only setup and the exact legacy migration exceptions. Production is MariaDB 10.11.15; MySQL is not a substitute.
- The migration rule is narrow: `npm run migrate` is the only apply route. Schema push, ORM migrate, and batch down are forbidden by [CODING_STANDARDS](../../../../CODING_STANDARDS.md).
- [Reliability checks](../../../../docs/agents/reliability-checks.md) is deliberately small. A proposed row needs evidence; an unmaintained row is removed. It selects checks; it does not replace API tests for denial behavior.
- [Verification map](../../../../docs/agents/verification-map.md) owns selector names and expected results. Browser rows stay CI-owned; local browser runs require `--local-run-reason`.
- [Issue tracker](../../../../docs/agents/issue-tracker.md) treats a bare `#42` as ambiguous because GitHub shares numbering across issues and PRs.

## Workarounds and traps

- The authorization lint rule proves a guard call exists on the handler path. The proxy validates sessions. API tests prove denial responses and unchanged data ([ADR-0011](../../../../docs/adr/0011-session-validation-in-proxy-and-handlers.md)).
- The historical 41-spec browser suite was removed on 2026-10-10 and is archived at tag `e2e-v1`. Do not cite it as live coverage.
- Local Playwright needs exported `INTEGRATION_DB_*` values and an owned disposable database. `.next/*.lock`, occupied ports, and non-MariaDB versions are explicit failures, not warnings.
- The Leads harness creates and drops its own database and refuses unsafe names. Point it only at loopback.
- The verification map names `e2e/specs/` files as maintained proof. A selector can be current while the full suite is not.
- Work Periods are live in source and have browser coverage, despite the stale "not implemented" note in [docs/README.md](../../../../docs/README.md) and [ADR-0038](../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)'s design-only framing.

## Related context

- [Documentation index](../../../../docs/README.md) is the published-guide entry point.
- [Repository map](../../README.md) locates code folders.
- [Leads integration guide](../../../../docs/app/leads/integration.md) details the HTTP harness the local-database guide invokes.
- [e2e README](../../../../e2e/README.md) owns the maintained browser list and UI boundaries.
- [Map maintenance](../../../../CODING_STANDARDS.md#architecture-map) applies when these paths or statuses change.
