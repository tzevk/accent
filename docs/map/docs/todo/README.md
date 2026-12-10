# docs/todo/

**Scope:** tracked plans, roadmaps, open follow-ups, and archived audits. A listed item is not proof of implementation.

Folder priority is intent, not freshness. `p0/` holds the highest-priority cutover; `p1/` and `p2/` hold proposals; `archive/` holds completed or superseded records.

## Active plans and follow-ups

| Document                                                                                     | Status                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [P0 CI route auth and E2E](../../../../docs/todo/p0/CI_ROUTE_AUTH_AND_E2E.md)                | Historical route-auth cutover: authorization moved from a standalone checker into lint, and the Leads/browser jobs merged. Current enforcement is the Oxlint rule in root `oxlint.config.ts`; repository required-check settings still need an administrator review. |
| [App health roadmap](../../../../docs/todo/p1/APP_HEALTH_ROADMAP.md)                         | 2026-08-19 audit. P0.1–P0.3 are marked fixed; P0.4's remaining risk is superseded by ADR-0013. P1 and P2 items remain proposals unless a dated note says otherwise.                                                                                                  |
| [Engineering challenges](../../../../docs/todo/p1/ENGINEERING_CHALLENGES.md)                 | Items 1, 2, 3, and 6 are superseded by the security remediation plan and ADR-0011–0014. Items 4 (payroll correctness) and 5 (connection pool) remain.                                                                                                                |
| [Project Margin and Scope Radar](../../../../docs/todo/p1/PROJECT_MARGIN_AND_SCOPE_RADAR.md) | Proposed, not implemented.                                                                                                                                                                                                                                           |
| [Bid-to-Actual Profit Memory](../../../../docs/todo/p1/BID_TO_ACTUAL_PROFIT_MEMORY.md)       | Proposed, not implemented. Depends on the unimplemented Bid Desk pricing design.                                                                                                                                                                                     |
| [13-Week Cash Forecast](../../../../docs/todo/p2/13_WEEK_CASH_FORECAST.md)                   | Proposed, not implemented.                                                                                                                                                                                                                                           |
| [Sales Escalation Queue](../../../../docs/todo/p2/SALES_ESCALATION_QUEUE.md)                 | Proposed, not implemented.                                                                                                                                                                                                                                           |
| [Attendance next steps](../../../../docs/todo/p2/ATTENDANCE_NEXT_STEPS.md)                   | Open proposals. The late-3-days rule and resigned-profile handling are both undecided.                                                                                                                                                                               |
| [Next.js 16 follow-ups](../../../../docs/todo/p2/NEXT16_UPGRADE_FOLLOWUPS.md)                | Open type and lint debt from the 15.5 → 16.3 upgrade. Nothing blocks shipping at hand-off.                                                                                                                                                                           |
| [Oxlint and Vite+](../../../../docs/todo/p2/OXLINT_AND_VITE_PLUS.md)                         | Deferred trial. It measured Oxlint ~26× faster but did not run the route-auth rule. Current root `oxlint.config.ts` runs that rule through `npm run lint`; treat the document's "ESLint remains required" status as historical.                                      |

## Archive

| Document                                                                                | State                                                                                                                                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Poor-practices audit](../../../../docs/todo/archive/POOR_PRACTICES_AUDIT.md)           | Historical 2026-07-23 audit. Several critical items are marked fixed; later source notes correct some findings. Re-verify before calling anything open.             |
| [Security remediation plan](../../../../docs/todo/archive/SECURITY_REMEDIATION_PLAN.md) | All seven workstreams implemented and verified on the 2026-09-28 branch. Deployment, credential rotation, TLS, and the production scrub stayed with the repo owner. |
| [Live monitoring presence](../../../../docs/todo/archive/LIVE_MONITORING_PRESENCE.md)   | Complete 2026-08-10, with 2026-08-11 follow-up fixes. The pre-implementation plan is retained below the status block.                                               |
| [Resource page decoupling](../../../../docs/todo/archive/RESOURCE_PAGE_DECOUPLING.md)   | Complete 2026-08-03. `ResourcePage.tsx` is deleted; `ResourceFormModal` remains.                                                                                    |

## Boundaries and traps

- Plans cite `migrations/*.js` and old `middleware.ts` paths. Current migrations live under `drizzle/`; the proxy lives at `src/proxy.ts`.
- The security plan's E2E artifacts and `scripts/check-route-auth.mjs` describe the 2026-09-28 layout. The harness was later removed and restored, and the route checker moved into lint; current enforcement is the Oxlint rule in root `oxlint.config.ts`.
- P0's CI cutover passed, but workflow YAML is not branch protection. Do not claim merges are gated without checking repository settings.
- The app health roadmap's P0.4 note is historical. ADR-0013 closed the spoofable-IP and per-instance-counter risks for `auth`/`heavy`.
- The poor-practices audit marks findings fixed and later adds source corrections. A checked box or an old severity label is not current evidence.
- Proposed business features depend on unimplemented foundations: Bid-to-Actual needs reviewed Proposal cost baselines; the Scope Radar needs approved cost budgets; the Cash Forecast needs dated cash evidence.

## Related context

- [Documentation index](../../../../docs/README.md) is the published list of plans and follow-ups.
- [ADR index](../adr/README.md) records which design proposals became decisions.
- [Repository map](../../README.md) locates the source an item would change.
- [Verification map](../../../agents/verification-map.md) distinguishes maintained coverage from proposed work.
