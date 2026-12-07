# src/server/leads

**Scope:** the Lead domain: records, queues, activity log, lifecycle decisions, corrections, conversion, downstream progress, and legacy review. All 12 files in this folder are covered below.

This folder is the authoritative server implementation for Lead behaviour. Routes pass an authenticated actor id. The modules validate input, enforce stage and owner rules, and decide transaction scope.

## Entry points

| File                                                                 | Responsibility                                                           | Key callers                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| [workflow.ts](../../../../../src/server/leads/workflow.ts)           | Create, update, delete, import, list, detail, owners, upcoming work      | `api/leads/**`, `_lib/route-helpers.ts`                         |
| [queues.ts](../../../../../src/server/leads/queues.ts)               | Pure parser and SQL builders for list filters and queues                 | `workflow.ts`, Lead list routes                                 |
| [shared.ts](../../../../../src/server/leads/shared.ts)               | Error contract, parsers, owner check, history writers, transaction guard | Every Lead module                                               |
| [activity-rows.ts](../../../../../src/server/leads/activity-rows.ts) | Activity-row writes and the `follow_up_date` mirror                      | `activities.ts`, `lifecycle.ts`, `workflow.ts`, `conversion.ts` |
| [activities.ts](../../../../../src/server/leads/activities.ts)       | Log, schedule, close tasks; timeline and work summary                    | `api/leads/[id]/activities`, tasks, timeline                    |
| [corrections.ts](../../../../../src/server/leads/corrections.ts)     | Versioned correction of a logged activity and its history                | `api/leads/[id]/activities/[activityId]/corrections`            |
| [lifecycle.ts](../../../../../src/server/leads/lifecycle.ts)         | Explicit Qualify, Nurture, Disqualify, Reopen; qualification facts       | `api/leads/[id]/stage`                                          |
| [conversion.ts](../../../../../src/server/leads/conversion.ts)       | Atomic Lead-to-Proposal handoff and work transfer                        | `api/leads/[id]/convert`                                        |
| [progress.ts](../../../../../src/server/leads/progress.ts)           | Canonical Proposal and Project block for a converted Lead                | detail route, Lead detail read                                  |
| [legacy-review.ts](../../../../../src/server/leads/legacy-review.ts) | Three legacy review dimensions and canonical-link guards                 | `api/leads/[id]/review`, Proposal routes                        |
| [db-schema.ts](../../../../../src/server/leads/db-schema.ts)         | Pilot Drizzle mapping for two tables                                     | `workflow.ts` upcoming-work read                                |
| [queues.test.ts](../../../../../src/server/leads/queues.test.ts)     | Unit proof of queue parsing and SQL conditions                           | `vitest`                                                        |

## Workflow and transaction ownership

- Mutations call `requireDbTransaction`. The helper throws unless the connection exposes begin, commit, and rollback.
- Every multi-write mutation uses one transaction. The single-row soft delete is one `UPDATE`.
- Transactions lock the Lead row with `FOR UPDATE` where needed, commit once, and roll back on failure.
- Read helpers such as `getLeadDetail` open a connection and release it. `getLeadReviewState` and `getLeadProposalProgress` accept an optional connection and release only their own.
- `createLead` retries generated Lead ids up to five times on retryable duplicate-number errors. Explicit ids fail with `duplicate_lead_id`.
- `importLeads` commits each CSV row separately. A failed row cannot leave a saved Lead behind an error message.

## Stage, owner, and work rules

- `leads.enquiry_status` stores a canonical stage or `NULL`. `legacy_stage` keeps unresolved evidence.
- `leads.owner_user_id` is the owner authority. `assigned_to` is not serialized. `legacy_owner_name` stays as evidence.
- `ASSIGNABLE_USER_FILTER` requires active-or-NULL status, active-or-NULL `is_active`, and `isDelete = 0`.
- Incoming owners use `parseExplicitOwner`, which rejects malformed ids. Internal lookups use `toNullableId`, which returns `null` for unusable values.
- Active stages need an owner and a dated outstanding activity. `assertActiveStageWorkRequirements` checks the activity row, not only the `follow_up_date` column.
- `lead_activities` is one log for completed evidence and scheduled tasks. Completed work excludes transferred copies with `source_activity_id IS NULL`.
- `syncFollowUpDateMirror` rewrites `leads.follow_up_date` from the earliest scheduled, non-transferred, non-deleted activity. Every write that changes outstanding work calls it.

## Boundaries and decisions

- Generic Lead edits cannot set `Converted`, leave or enter `Disqualified`, or bypass qualification evidence. Those paths return 409.
- `lifecycle.ts` applies explicit decisions with a reason, stage history, owner validation, and a real scheduled row. Disqualify cancels outstanding work and keeps its rows.
- `conversion.ts` creates one canonical Proposal, marks the Lead Converted, records `lead_conversions`, writes stage history, and transfers scheduled work in one transaction. The unique index `uk_proposals_canonical_lead` is the database backstop.
- The conversion repeat path commits before reading and returns the existing Proposal without writing. A duplicate-key race falls back to the same answer.
- `corrections.ts` uses the activity `version` as the concurrency token. A correction never changes stage and never becomes a second activity.
- `legacy-review.ts` resolves only open items, requires a reason, and appends to `lead_legacy_reviews`. Reviewer name is stored with the decision.
- Proposal routes call `assertSingleAuthoritativeLeadLink` and `refreshLeadProposalState` from this folder. Those helpers lock the Lead row and own no transaction.

## Workarounds and traps

- `toMysqlDateTime` writes local MySQL `DATETIME` text. `toIsoDateTime` treats a date-only value as midnight and does not shift zones.
- Queue date windows use `CURDATE()` and `DATE_ADD`, the same database-day policy as the dashboard.
- Unknown stage or owner filters produce `1 = 0`; they do not leak unfiltered rows.
- `my_leads` uses the authenticated viewer id. A missing viewer produces `1 = 0`.
- Lead source labels are free text. The report layer compares them with `BINARY`; the Lead list does not normalize them.
- `db-schema.ts` maps only `leads` and `lead_activities`. All other tables are raw SQL over the migration-authored schema.
- Detail duplicate candidates match trimmed company and project description, capped at 20. They are review hints, not merges.

## Related context and proof

- [Legacy review and canonical Proposal](../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md)
- [Activity log and conversion handoff](../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md)
- [Lead work queue pilot guidance](../../../../../CODING_STANDARDS.md)
- [Lead integration guide](../../../../../docs/app/leads/integration.md) and [operator guide](../../../../../docs/app/leads/operator-guide.md)
- [Queue unit tests](../../../../../src/server/leads/queues.test.ts) define queue semantics.
- `e2e/specs/lead-work.spec.ts` and `e2e/specs/lead-conversion.spec.ts` exercise the workflows end to end.
