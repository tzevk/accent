# src/components/leads

**Scope:** the Lead workspace: detail editor, stage decisions, activity logging and correction, ownership, conversion, legacy review, import/create, and the timeline.

Server rules decide. These components collect facts, display server state, and attach refusals to the field that caused them.

## Entry points

| File                                                                                                                                                             | Responsibility                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [types.ts](../../../../../src/components/leads/types.ts)                                                                                                         | Lead list/detail, timeline, correction, lifecycle, conversion, task, work-queue, and import response types. Re-exports the canonical stage, review, activity, and progress types. |
| [queries.ts](../../../../../src/components/leads/queries.ts)                                                                                                     | React Query keys and hooks for list, detail, owners, company directory, and timeline.                                                                                             |
| [OwnerSelect.tsx](../../../../../src/components/leads/OwnerSelect.tsx)                                                                                           | Owner selector backed by `/api/leads/owners`; an empty value means unassigned intake.                                                                                             |
| [LeadAssignForm.tsx](../../../../../src/components/leads/LeadAssignForm.tsx)                                                                                     | Sends only `owner_user_id` through `PUT /api/leads/:id`, so `leads:assign` works without `leads:update`.                                                                          |
| [LeadCreateForm.tsx](../../../../../src/components/leads/LeadCreateForm.tsx)                                                                                     | Manual creation. Stage is fixed at New; owner is omitted unless an assign-capable user overrides the creator default.                                                             |
| [LeadImportForm.tsx](../../../../../src/components/leads/LeadImportForm.tsx)                                                                                     | CSV template and upload. File owner names stay evidence; only the selected owner id is sent.                                                                                      |
| [LeadActivityForm.tsx](../../../../../src/components/leads/LeadActivityForm.tsx)                                                                                 | Records Call, Email, Meeting, or Note, plus an optional dated next action. Calls require an outcome; notes stay plain text.                                                       |
| [ActivityCorrectionForm.tsx](../../../../../src/components/leads/ActivityCorrectionForm.tsx)                                                                     | Version-matched correction of one activity, with a required reason and retained before/after history.                                                                             |
| [LeadTimeline.tsx](../../../../../src/components/leads/LeadTimeline.tsx)                                                                                         | Chronological activity, stage, and ownership evidence. Shows unknown author, outcome, or legacy evidence explicitly.                                                              |
| [LeadDetailsEditor.tsx](../../../../../src/components/leads/LeadDetailsEditor.tsx)                                                                               | Ordinary field correction. Stage and owner are absent and never sent. Only changed fields submit.                                                                                 |
| [LegacyReviewPanel.tsx](../../../../../src/components/leads/LegacyReviewPanel.tsx)                                                                               | Preserved legacy values, unknown facts, per-type resolution controls, required reasons, and review history.                                                                       |
| [LeadProposalProgress.tsx](../../../../../src/components/leads/LeadProposalProgress.tsx)                                                                         | Downstream Proposal and Project block; supports none, unresolved, restricted, and available states.                                                                               |
| [LeadConversionAction.tsx](../../../../../src/components/leads/LeadConversionAction.tsx)                                                                         | One Lead-to-Proposal handoff request. Also renders a compact list-row action.                                                                                                     |
| [LeadLifecycleActions.tsx](../../../../../src/components/leads/LeadLifecycleActions.tsx)                                                                         | The single Lead Stage control: ordinary stage edits or explicit, reasoned lifecycle decisions.                                                                                    |
| [LeadStageBadge.tsx](../../../../../src/components/leads/LeadStageBadge.tsx)                                                                                     | Canonical stage badge; a null stage renders "Needs review".                                                                                                                       |
| [OwnershipHistory.tsx](../../../../../src/components/leads/OwnershipHistory.tsx), [DuplicateReview.tsx](../../../../../src/components/leads/DuplicateReview.tsx) | Assignment audit trail and read-only duplicate candidates. Nothing merges.                                                                                                        |

## Boundaries and decisions

- `LeadAssignForm` and `LeadDetailsEditor` deliberately split the write surface. Assignment needs `leads:assign`; ordinary edits need `leads:update`; neither sends the other's fields.
- `LeadLifecycleActions` treats New, Attempting Contact, and Connected as ordinary `PUT` changes. Qualified, Nurture, Disqualify, and Reopen use the explicit stage route with their reason and next-action rules. Converted is never a destination.
- A disqualification or reopen requires a reason. Active stages require an owner and a dated next action when the Lead lacks one. A user without `leads:assign` can only proceed if an owner is already set.
- `LeadDetailsEditor` requires a follow-up date while the Lead is at an active stage. Converted and Disqualified Leads hide the control; an existing dirty draft survives the stage change but the date is not submitted.
- `ActivityCorrectionForm` sends the version it read. A `409` with `correction_conflict` must reload, not overwrite. Only changed correction fields travel; clearing a value sends null.
- `LeadConversionAction` attaches known refusal messages to contact, need, owner, or title. A canonical Proposal already exists path opens it instead of converting again.
- `LegacyReviewPanel` resolves one open item at a time. Stage, owner, and Proposal-link decisions have separate permission flags; `unassigned` is the owner choice with no value.
- `LeadProposalProgress` hides Proposal title, status, value, and navigation from a reader without Proposal access, and marks a restricted Project separately.

## Workarounds and traps

- `OwnerSelect` uses `aria-label` rather than a visually hidden label because an absolutely positioned hidden label outside a positioned ancestor can land at the document bottom. Callers already have a visible heading.
- `LeadDetailsEditor` updates only the follow-up draft when the authoritative server date changes or the Lead closes. Other unsaved values stay. Do not reset the whole draft on refetch.
- `LeadDetailsEditor` focuses the company input on open and the error summary after a failed save. The form is plain controlled React state, not TanStack Form.
- `LeadTimeline` derives the activity id from the entry key prefix `activity:`. Changing the timeline key format breaks correction targeting.
- `LeadActivityForm` starts `occurred_at` in local browser time; the API receives a `datetime-local` string without an offset.
- Import and create do not deduplicate names against users or companies. A created Lead starts at New on the server; the client never sends a stage.
- `LeadLifecycleActions` uses refs to focus the failing owner, date, or reason control. Submit is guarded twice by `saving` and `submittingRef`.
- `LeadProposalProgress` uses router `push`, not a link, for the Proposal and Project buttons.
- The detail page composition lives in [src/app/leads/[id]/page.tsx](../../../../../src/app/leads/[id]/page.tsx); list and new pages are beside it.

## Existing proof

| Test                                                                                                   | Contract                                                                                                  |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| [LeadActivityForm.test.tsx](../../../../../src/components/leads/LeadActivityForm.test.tsx)             | Canonical activity kinds/outcomes, required call outcome, email reply, next-action date, permission copy. |
| [ActivityCorrectionForm.test.tsx](../../../../../src/components/leads/ActivityCorrectionForm.test.tsx) | Label set, retained history, required reason, changed-fields payload, conflict message.                   |
| [LeadTimeline.test.tsx](../../../../../src/components/leads/LeadTimeline.test.tsx)                     | Scheduled vs completed, unknown author/outcome, empty vs failed vs loading.                               |
| [LeadDetailsEditor.test.tsx](../../../../../src/components/leads/LeadDetailsEditor.test.tsx)           | Draft survival, changed-fields payload, closed-Lead date handling, refusal focus, read-only mode.         |
| [LeadLifecycleActions.test.tsx](../../../../../src/components/leads/LeadLifecycleActions.test.tsx)     | Stage options, reason/cancellation copy, owner/date rules, decision vs update route, refusals.            |
| [LeadConversionAction.test.tsx](../../../../../src/components/leads/LeadConversionAction.test.tsx)     | Handoff request, field-attached refusals, existing Proposal, stage gating, compact permission copy.       |
| [LegacyReviewPanel.test.tsx](../../../../../src/components/leads/LegacyReviewPanel.test.tsx)           | Preserved evidence, unknown facts, per-type permissions, reason requirement, resolution history.          |
| [LeadProposalProgress.test.tsx](../../../../../src/components/leads/LeadProposalProgress.test.tsx)     | None/unresolved/restricted/available states and navigation.                                               |

These tests identify intended contracts; they do not record a passing run.

## Related context

- [ADR-0031](../../../../adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0032](../../../../adr/0032-lead-activity-log-and-conversion-handoff.md), [ADR-0034](../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md).
- Shared rules: [lead-stages](../../../../../src/lib/lead-stages.ts), [lead-lifecycle](../../../../../src/lib/lead-lifecycle.ts), [lead-conversion](../../../../../src/lib/lead-conversion.ts), [lead-activities](../../../../../src/lib/lead-activities.ts), [lead-progress](../../../../../src/lib/lead-progress.ts).
- [Components root](../README.md) and [app guide](../../app/README.md).
