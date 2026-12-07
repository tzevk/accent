# docs/app/leads/

**Scope:** the Lead workspace and the authenticated HTTP harness that proves its behavior.

Two documents split audience. The operator guide describes the current screens and rules; the integration guide describes a disposable-database proof and its eighty-five scenarios.

## Entry points

| Document                                                                | Use it for                                                                                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Lead operator guide](../../../../../docs/app/leads/operator-guide.md)  | Creating and editing an enquiry, assigning owners, importing CSV, the stage vocabulary, legacy review, activity logging, queues, and the Lead-to-Proposal handoff. |
| [Leads integration guide](../../../../../docs/app/leads/integration.md) | Running `npm run test:integration` against a disposable MariaDB database. Documents fixtures, eighty-five scenarios, `--keep`, CI wiring, and troubleshooting.     |

## Current behavior

- One Lead is one project enquiry. Creating separate Leads for separate needs is the rule, not a UI preference.
- The Lead workspace at `/leads/[id]` holds details, owner, stage, timeline, legacy review, and Proposal progress. `/leads/[id]/edit` redirects to the inline editor.
- One stage vocabulary is shared by create, edit, import, filters, and counters. Proposal negotiation, approval, and a won sale are not Lead stages.
- Ownership is a stable user reference. The legacy display name remains evidence and never resolves by similarity.
- Unresolved legacy stage, owner, and multiple-Proposal cases are decisions with a reason, reviewer, and time. The system never guesses.
- One enquiry has one canonical Proposal. The handoff creates it, marks the Lead Converted, records evidence, and moves scheduled work. It is one transaction.
- A Converted Lead keeps its history and points at its Proposal. Proposal and Project details obey their own read permissions.

## Boundaries and decisions

- [ADR-0031](../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md) owns legacy review and the canonical Proposal guard.
- [ADR-0032](../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md) owns one activity log, stage movement, corrections, and the transactional handoff.
- [ADR-0012](../../../../../docs/adr/0012-rich-text-trust-boundary.md) applies to the Proposal description carried from the Lead.
- The integration runner is `scripts/leads-integration/runner.ts`; it is authoritative for registered scenario names. The guide's table describes intended proof.
- [Verification map](../../../../../docs/agents/verification-map.md#leads-http-outcomes) points at representative scenario selectors. One selector proves that scenario; the full run covers the outcome group.

## Workarounds and traps

- The integration guide's verification record dated 2026-10-20 says eighty-three scenarios, Node 24, and older command names. The current table has eighty-five scenarios and CI uses Node 26. Treat the record as history for that revision, not current counts.
- The harness runs Next.js with Webpack on Windows because Turbopack intermittently returned HTML 404 for existing routes. CI keeps the default bundler.
- The staged ticket-369 and ticket-370 migrations are pinned by manifest ID in the runner. Renaming either historical ID requires updating the runner constants.
- A selected scenario still migrates and seeds the full fixture set. It shorts the run, not the setup.
- `--keep` retains the server and database only after a full pass; cleanup drops the database on failure and aborts if the drop fails.
- The historical verification record cites `test:integration:leads` and `check:route-auth`; both names are retired.

## Related context

- [Application docs](../README.md) place this folder among the product areas.
- [Local database guide](../../../../../docs/agents/local-database.md) owns the shared loopback and migration rules.
- [Repository map](../../../README.md) locates the Lead and Proposal source folders.
- [API map](../../../src/app/api/README.md) links the Lead route area.
