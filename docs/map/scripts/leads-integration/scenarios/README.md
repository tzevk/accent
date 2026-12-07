# scripts/leads-integration/scenarios

**Scope:** workflow scenarios for the Leads harness. The eight report slices are detailed in [report scenarios](reports.md).

Each file exports functions with the signature `(context: ScenarioContext) => Promise<void>`. The runner supplies the HTTP client, independent reader, fixture identities, and run tag.

## Files and proof

The eight report files are [report-intake.ts](../../../../../scripts/leads-integration/scenarios/report-intake.ts), [report-current-state.ts](../../../../../scripts/leads-integration/scenarios/report-current-state.ts), [report-conversion.ts](../../../../../scripts/leads-integration/scenarios/report-conversion.ts), [report-timing.ts](../../../../../scripts/leads-integration/scenarios/report-timing.ts), [report-work.ts](../../../../../scripts/leads-integration/scenarios/report-work.ts), [report-audit.ts](../../../../../scripts/leads-integration/scenarios/report-audit.ts), [report-print.ts](../../../../../scripts/leads-integration/scenarios/report-print.ts), and [report-export.ts](../../../../../scripts/leads-integration/scenarios/report-export.ts). Their proof is in [report scenarios](reports.md).

| File                                                                                                                        | Scenarios                                                 | Main proof                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [creator-assignment.ts](../../../../../scripts/leads-integration/scenarios/creator-assignment.ts)                           | `creator-assignment`                                      | Creation defaults owner to the authenticated creator and stage to New.                                                                                         |
| [assignment.ts](../../../../../scripts/leads-integration/scenarios/assignment.ts)                                           | `permitted-assignment`, `denied-assignment-no-mutation`   | Reassignment records actor and prior owner; a denied or anonymous write persists nothing.                                                                      |
| [imports.ts](../../../../../scripts/leads-integration/scenarios/imports.ts)                                                 | Seven import scenarios                                    | CSV owner evidence never resolves by name; malformed owners and active-stage gaps refuse the row; raw stage and owner text stays verbatim.                     |
| [reads.ts](../../../../../scripts/leads-integration/scenarios/reads.ts)                                                     | `separate-enquiries`, `duplicate-review`, `durable-reads` | Same company with different needs stays separate; duplicate candidates surface without merging; list and detail read durable values.                           |
| [legacy.ts](../../../../../scripts/leads-integration/scenarios/legacy.ts)                                                   | `legacy-evidence`                                         | Only a unique name and exact stage map; duplicate names, unknown labels, and a `Converted to Proposal` label stay in review.                                   |
| [legacy-review.ts](../../../../../scripts/leads-integration/scenarios/legacy-review.ts)                                     | Seven review and Proposal-link scenarios                  | A reviewer resolves owner, stage, and canonical Proposal with a reason; duplicate links stay visible; generic edits cannot settle a review item.               |
| [activities.ts](../../../../../scripts/leads-integration/scenarios/activities.ts)                                           | Ten activity and queue scenarios                          | No Answer moves to Attempting Contact; a connected call or confirmed reply moves to Connected; notes never move the stage; the last task needs a replacement.  |
| [corrections.ts](../../../../../scripts/leads-integration/scenarios/corrections.ts)                                         | Seven correction scenarios                                | A correction keeps before/after values, reason, actor, and version; it never adds a second activity or replays a stage move.                                   |
| [lifecycle.ts](../../../../../scripts/leads-integration/scenarios/lifecycle.ts)                                             | Fourteen decision scenarios                               | Qualify, Nurture, Disqualify, and Reopen enforce their evidence; conversion and disqualification stay audited actions; converted Leads take no Lead-side work. |
| [queues.ts](../../../../../scripts/leads-integration/scenarios/queues.ts)                                                   | Nine queue scenarios                                      | My Leads uses the session identity; due dates use the database calendar; counters cover the full filtered dataset; deleted Leads leave rows and counters.      |
| [conversion.ts](../../../../../scripts/leads-integration/scenarios/conversion.ts)                                           | Fifteen handoff scenarios                                 | The handoff needs three grants; one canonical Proposal; work transfers with links in both directions; repeat, concurrency, conflict, and rollback are covered. |
| [proposal-progress.ts](../../../../../scripts/leads-integration/scenarios/proposal-progress.ts)                             | Six downstream scenarios                                  | A converted Lead reads the Proposal and later Project through the canonical link; readers without grants see a restricted marker, not fields.                  |
| [soft-delete.ts](../../../../../scripts/leads-integration/scenarios/soft-delete.ts)                                         | `soft-deleted-lead-keeps-its-proposal-state`              | Editing or deleting a linked Proposal leaves a deleted Lead's canonical link and review state alone.                                                           |
| [proposal-canonical-differential.ts](../../../../../scripts/leads-integration/scenarios/proposal-canonical-differential.ts) | `proposal-canonical-differential`                         | Eight seeded cases compare the stored canonical rule with an independent oracle.                                                                               |
| [proposal-quotation.ts](../../../../../scripts/leads-integration/scenarios/proposal-quotation.ts)                           | `proposal-quotation-history`                              | Draft versioning, revision snapshots, optimistic conflicts, validation, PDF printing, and deleted-Proposal behaviour.                                          |

## Mechanics

- Every scenario uses Zod schemas for response envelopes. Unexpected shapes fail the scenario.
- Every write assertion is paired with a reader query, including refusals that must persist nothing.
- Scenarios spread requests across fixture sessions because the app enforces 120 requests per minute per session.
- Dates that must be relative use the database calendar day or a local future date. Fixed historical dates belong to reports.
- `context.trackLead(id)` records created Leads. The runner reports the count but does not delete them; the database is dropped.
- The conversion rollback uses a trigger installed by the runner in the disposable database. No test-only application route or flag exists.
- `proposal-quotation.ts` writes its payload from a hand-written literal rather than importing the app's contract, so a schema change must be reflected deliberately.

## Important distinctions

- A call outcome and an email reply flag are different evidence. A sent email is an attempt; only `reply_confirmed` is contact.
- A scheduled activity with a stored `transferred_followup_id` is proposal work, not Lead work.
- `Corrected` is a history fact, not a second completed activity.
- A quote/Proposal status is never a won sale. The handoff creates a DRAFT.
- A `Converted` label alone is not handoff evidence. Reports treat that as an unknown outcome.
- Scenario order matters because they share one database. Each scenario owns its rows and actor, but some later scenarios verify state built earlier.

## Related context

- [Harness mechanics](../README.md) owns target safety, setup, and cleanup.
- [Report scenarios](reports.md) owns the eight Lead Audit slices.
- [Leads operator guide](../../../../app/leads/integration.md) owns the scenario table and keep mode.
- [ADR-0031](../../../../adr/0031-legacy-lead-review-and-canonical-proposal.md) and [ADR-0032](../../../../adr/0032-lead-activity-log-and-conversion-handoff.md) own review, activity, correction, and handoff decisions.
