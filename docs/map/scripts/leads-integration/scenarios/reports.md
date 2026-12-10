# scripts/leads-integration/scenarios — reports

**Scope:** the eight Lead Audit report scenarios under `scenarios/report-*.ts`.

Every file seeds independent rows with explicit times, derives expected figures from those values, and reads the report over authenticated HTTP. No scenario uses the report's own aggregate as its oracle.

## Shared contract

- `reportReader` holds `leads:read` and `reports:read`.
- `reportOnly`, `readOnly`, and `projectReportOnly` are refused.
- A super admin bypasses the grants.
- Export additionally requires `reports:export`.
- Report reads snapshot their source tables and assert no mutation.
- Invalid dates, ranges, filters, metrics, groups, views, and evidence types return 422 with a specific code.

The composed route is `/api/reports/lead-audit`. Dedicated routes expose the register, current state, conversion, timing, work, audit, deleted evidence, narrative, coverage, and download slices.

## Intake — `report-intake.ts`

Eleven fixtures prove calendar boundaries, deleted-row exclusion, and source-label fidelity. May has 8 recorded Leads, 7 Enquiry Dates, 1 missing date, and 6 distinct sources. `Website`, `website`, and `  Website  ` stay separate labels. A Lead recorded before May but dated inside counts only in the Enquiry Date population.

Presets use the database day. The register is deterministic and newest first. `recorded`, `enquired`, and `missing_enquiry_date` are separate populations. Imported Leads count at entry, not by their CSV Enquiry Date. Literal source labels `all` and `__missing__` do not collide with UI sentinels.

## Current state — `report-current-state.ts`

The report observes live state at generation time and explicitly ignores the selected period. Twelve Leads form the workload: 9 assignee, 1 unassigned, 1 creator, 1 inactive owner. Risks are `unassigned` 1, `untouched` 10, `overdue` 2 Leads, `due_today` 1, and `no_next_action` 3.

A historical range returns the same figures with an `ignored_filters` entry for the period. Actor and outcome filters are ignored and never become ownership. Evidence counts distinct Leads for lead queues, but overdue and due-today evidence lists individual scheduled work items. Reassignment changes workload and not activity authorship.

## Conversion — `report-conversion.ts`

Nine cohort Leads produce 5 evidenced handoffs, a 55.56% rate, 4 dated conversion events, 1 undated canonical link, 1 unresolved link, 1 stage-only claim, and 2 Leads without handoff evidence. Those evidence states partition the cohort. The selected period has 4 handoffs; it never gets a "period conversion rate".

Source rows preserve exact labels. Stage distribution is present state, not a funnel. Downstream Proposal and Project values are `available` or `restricted` by the independent grants; a Projects-only reader cannot see Proposal fields. Cohort outcomes are `project`, `proposal_only`, `proposal_rejected`, `disqualified`, `still_lead`, or `unknown`.

A rejected Proposal's reason round-trips through the Proposal PUT/GET API and preserves existing notes. A current Disqualified Lead reports only its latest disqualification reason; a reasonless current Disqualification stays `unknown`.

## Timing — `report-timing.ts`

The clock is system entry (`created_at`). The event is the earliest evidenced completed outreach. The metric uses seconds.

- Odd samples use the middle duration as median and nearest-rank p90.
- Even samples average the two middle durations.
- A one-item sample is its own median and p90.
- An empty cohort or a cohort with no valid sample is unavailable, never zero.
- A same-instant interval is a valid zero.
- A negative or pre-entry interval is reported and excluded, never clamped.
- A missing occurrence timestamp is `missing_timestamp`.
- An earlier dated outreach with an unknown-time row is `incomplete_earlier`.
- Duplicate same-time outreach rows count once and the earliest row wins the tie.
- Deleted Leads and activities, notes, and scheduled work do not become valid samples.

Activity and audit filters are disclosed as ignored by timing rather than silently narrowing it.

## Work — `report-work.ts`

Work is dated by occurrence time, not recording time. The main fixture set has 16 completed activities: 8 calls, 3 emails, 1 meeting, 3 notes, and 1 unknown type. Twelve are outreach, 7 Leads were worked, 5 had outreach, 3 activities were successful contact, and 2 Leads had successful contact.

Coverage counts unknown date, type, author, inactive author, missing and unrecognized call outcomes, missing email reply evidence, cancelled work, and deleted activity rows. Authorship follows `created_by`, including inactive and soft-deleted users, and never the Lead's current owner. Deleted Leads and activities leave totals. A correction changes the live outcome and marks the row corrected; it never adds a completed activity.

Work filters narrow work only. Intake totals and trends stay unchanged.

## Audit — `report-audit.ts`

The audit is dated by recording time. Thirteen evidenced rows cover activities, stage changes, owner changes, corrections, legacy reviews, and conversions. A row recorded later but occurring earlier stays in its recording period. Ties order by type, then id.

Deleted evidence is a separate view. A deleted Lead, its retained activity, and an activity deleted on a live Lead are labelled. Deletion actor and time are `known: false`; the view never borrows `updated_at`.

Narrative is on demand and returns plain text fields. Proposal-link reviews and downstream conversion facts are `Restricted` without the source grants. Coverage reports unknown facts as counts, discloses history limits, and never turns missing facts into zeroes.

## Print — `report-print.ts`

The printable summary reads the same authenticated report body; no browser test is added. The fixture cohort has 7 Leads, 2 evidenced handoffs, a 28.57% rate, and 1 timing sample. Current risks come from the risk fixtures, even under a historical period.

Printing needs `reports:read` and `leads:read`, not `reports:export`. Proposal values require `proposals:read`; Project values additionally require `projects:read`. A denied Project stays `restricted`, not `none`.

## Export — `report-export.ts`

The workbook includes every page of the register, work, audit, deleted, and downstream evidence. It requires `reports:export`. The default workbook withholds narrative and restricted titles. `include_narrative=1` adds narrative for a caller that also holds the source grants; it does not bypass those grants.

The summary "figures at this observation" use literal expected values, and every reconciliation row says `Yes`. Formula-like user text is stored as a text cell with no formula. Unknown source and unknown author are labelled, not blank.

## Related context

- [Scenario harness](README.md) owns shared mechanics and actor sessions.
- [Leads integration](../README.md) owns database setup and permissions.
- [Lead Audit report routes](../../../../../src/app/api/reports/lead-audit/) implement the surface.
- [ADR-0031](../../../../adr/0031-legacy-lead-review-and-canonical-proposal.md) owns canonical Proposal evidence.
- [ADR-0032](../../../../adr/0032-lead-activity-log-and-conversion-handoff.md) owns activity and handoff evidence.
