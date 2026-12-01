# Lead outcomes report

## Problem Statement

Management needs one reliable list of the current outcomes of Leads recorded in Accent.
Readers need to find a Lead, understand its latest verified outcome, and open the relevant downstream record.

Lead system entry is not the same as the stated Enquiry Date.
Lead Conversion is a Proposal handoff, not a sale won.
A missing Project does not prove that a Lead or Proposal failed.
Restricted or incomplete downstream evidence must remain unknown rather than become a guessed outcome.

The report uses current corrected facts, including when the selected intake period is in the past.
It does not reconstruct what the system knew at the end of that period.

## Solution

Provide an internal **Lead outcomes** report at `/reports/lead-audit`, within the existing Reports navigation.
Keep the existing route and access grants. The navigation entry is renamed from **Lead Audit and Performance** to **Lead outcomes**.

The report is one paginated list of Leads.

- Default to the current calendar month through today, using Lead system-entry dates.
- Show the newest system entries first, with deterministic ordering for equal timestamps.
- Show each Lead's latest verified outcome from current corrected records.
- Provide search, a date range, and one outcome filter. Omitting the outcome filter includes all outcomes.
- Keep the applied filters in the URL so reload, browser Back, and shared links preserve the selection.
- Show the matching total after all filters, with 25 rows per page.
- Link each Lead to its existing operational detail.
- Link the applicable downstream source record when the reader has permission.
- Show a disqualification reason only when the current outcome is Disqualified.
- Show a recorded Proposal rejection reason on a rejected Proposal outcome. Add or revise it under **Edit Proposal** after selecting **Rejected**.

Do not show the former tabs, overview cards, audit drill-downs, print controls, or export controls.

### Outcome vocabulary

The `outcome_group` filter and row field use these values.

| Value               | Meaning                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `project`           | A permitted, resolved current Project is linked through the Lead's downstream evidence.                                             |
| `proposal_only`     | A canonical Proposal exists without a linked Project. Draft, approved, and other non-rejected Proposal states remain Proposal only. |
| `proposal_rejected` | The canonical Proposal has an explicit rejection and no linked Project.                                                             |
| `disqualified`      | The Lead is currently Disqualified, has a recorded reason, and has no higher-precedence downstream outcome.                         |
| `still_lead`        | The Lead has a known active stage and no evidenced Proposal or Project outcome.                                                     |
| `unknown`           | Available evidence cannot establish a verified outcome without guessing.                                                            |

Apply the precedence Project > Proposal > Lead.
A linked Project takes precedence over Proposal and Lead state.
An explicit Proposal rejection takes precedence over Proposal-only and Lead state.
A Proposal without a Project remains Proposal only unless it is explicitly rejected.
Use the current Lead stage only when downstream evidence does not establish a higher-precedence outcome.

Return `unknown` when downstream evidence is restricted or unresolved and present, when only a retained handoff remains, when a Converted Lead has no supporting evidence, or when the Lead stage is unknown.
Never infer rejection, disqualification, or failure from the absence of a Project.

### API and storage contract

Use the existing `GET /api/reports/lead-audit/conversion/evidence` operation with `evidence=cohort`.
The optional `outcome_group` parameter accepts `project`, `proposal_only`, `proposal_rejected`, `disqualified`, `still_lead`, or `unknown`.
Omit it to include every outcome.

Each cohort row carries `outcome_group` and may carry `disqualification_reason`.
Supply `disqualification_reason` only for a currently Disqualified outcome.
Supply `proposal_rejection_reason` only for a rejected Proposal outcome that the reader may see.
Keep the existing rows, parameters, response conventions, and other evidence modes unchanged.
Do not add a report endpoint or data store.

### Production rollout

The Proposal editor saves rejection reasons in the nullable `proposals.rejection_reason` column.
Apply `20261130144318_proposal_rejection_reason` before deploying Lead outcomes.
If merging to `main` triggers the deployment, apply it before merging.
Without the column, saving a nonempty rejection reason returns `503`.

1. Confirm a verified backup and get explicit approval for the configured production database.
2. From the reviewed release candidate, run `npm run migrate:prod:status`.
   Confirm that every pending migration belongs to the reviewed release.
3. Run `npm run migrate:prod` from that release candidate.
4. Run `npm run migrate:prod:status` again and confirm the migration is applied.
   Verify that `proposals.rejection_reason` exists and accepts `NULL`.
5. Deploy the application after verification. If application rollback is needed, leave the additive column in place.

### Superseded interface

The earlier **Lead Audit and Performance** interface is superseded.
It provided Overview, Intake and sources, Work and accountability, Audit evidence, and Data coverage views.
It also provided Excel export and a print-ready summary.
Those views and controls are not part of Lead outcomes.
Their unchanged server operations and historical implementation details remain recorded below for compatibility and audit context.

## User Stories

1. As a manager, I want one Lead outcomes list, so that I can review current outcomes without switching report views.
2. As a manager, I want the current month selected initially, so that I can review recent system entries immediately.
3. As a manager, I want custom dates and search, so that I can find a relevant intake population.
4. As a manager, I want one outcome filter, so that I can review a specific kind of result.
5. As a manager, I want the matching total and 25 rows per page, so that I can understand and navigate the filtered population.
6. As a reader, I want the latest corrected outcome, so that old events do not override current facts.
7. As a reader, I want permission-aware downstream links, so that I can open the applicable source record without exposing restricted data.
8. As an auditor, I want unknown outcomes kept explicit, so that missing or restricted evidence does not become a guessed failure.
9. As a manager, I want the current disqualification reason, so that I can understand why a Lead was disqualified.
10. As an administrator, I want the existing route and grants preserved, so that the rename does not change access.

## Implementation Decisions

### Module shape and integration

- Reuse the existing Lead reporting module and its authenticated read operations.
- Keep query rules, evidence selection, coverage, and authorization consistent across existing consumers.
- Let the Lead outcomes list read the existing cohort evidence operation.
- Reuse existing Lead vocabulary, source authorization, database access, and report conventions.
- Keep the existing Reports navigation, route, and grants.
- Do not create a generic reporting framework, new event store, parallel Lead lifecycle, or source-cleaning subsystem.
- No new business tables or source-data migrations are required.
- Use the shared database pool and existing connection limits. Do not create a report-specific pool.
- Preserve existing operational write behavior. Report reads must not change Leads, work, ownership, or history.

### Current interface and interaction contract

- Read the cohort population from the existing conversion evidence operation.
- Keep the existing shared date and search parameters. Date filtering uses Lead system-entry dates.
- Default to the current calendar month through today.
- Apply search, dates, and the optional outcome filter before calculating the matching total and paginating.
- Return 25 rows per page and order by system-entry date descending, with deterministic tie-breaking.
- Resolve each row from current corrected state at the observation time, not from state at the selected period's end.
- Return `outcome_group` on every cohort row and `disqualification_reason` only for a current Disqualified outcome.
- Keep restricted downstream facts absent from payloads. Never infer an outcome from absent protected fields.
- Link the Lead and, when applicable and permitted, the downstream source record.
- Use the existing success and error response conventions. Anonymous requests return 401; missing required grants return 403; invalid parameters return 422.
- Keep loading, empty, and error states distinct so that a failed request cannot look like an empty successful report.
- Do not show tabs, overview cards, audit drill-downs, print controls, or export controls.

The following server data and authorization contracts remain unchanged.
Some are no longer exposed by the current interface, but existing consumers and evidence modes still use them.

### Superseded toolbar and drill-down contract

The former shared toolbar supported period presets, current owner, source, current stage, priority, actor, activity type, outcome, and event-type filters.
It also provided Apply, Reset, Export Excel, Print, and metric drill-downs.
Those controls are superseded and must not be restored to Lead outcomes.
The existing server parameters remain unchanged for their existing callers.

### Date bases and populations

- Operational populations exclude soft-deleted Leads and applicable soft-deleted child evidence.
- Keep deleted-record evidence as an explicitly separate audit population.
- Leads recorded means Lead creation timestamps within the selected period, including imports recorded then.
- Enquiries dated in period means the stated Enquiry Date falls within the selected period.
- These are different measures. Do not rename system entry as actual receipt or substitute one date for the other.
- The Lead Intake Cohort contains distinct non-deleted Leads first recorded during the selected period.
- Period work uses known activity occurrence times, including work on Leads recorded before the selected period.
- Audit changes use their supported recording timestamps, independently of underlying work occurrence times.
- Current operational risks use live state at observation time, not the selected period's end.
- Use the application's existing database-calendar policy. Include both selected calendar dates.
- Timestamp queries use an inclusive start and exclusive next-day end to preserve calendar boundaries.
- Never substitute record creation, editing, or recording timestamps for unknown enquiry, occurrence, stage-entry, or conversion dates.
- Undated evidence remains inspectable. Date-based metrics disclose applicable exclusions and coverage.

### Work, contact, and accountability

- Completed work includes completed calls, emails, meetings, and notes, reported separately by type.
- Scheduled and cancelled rows are not completed work. Unknown activity types remain explicitly unknown.
- Lead Outreach includes completed calls, emails, and meetings, not notes or future actions.
- Distinct Leads with outreach count each matching Lead once within the work period.
- Successful contact follows existing rules: Connected calls and confirmed email replies only.
- Failed calls remain completed work and outreach without becoming successful contact.
- A meeting remains outreach without automatically satisfying the existing successful-contact definition.
- Keep scheduled work transferred to a Proposal out of outstanding Lead work after handoff.
- Group recorded work by its author. Preserve unknown authors and retained references to inactive accounts.
- Do not assume that an activity author necessarily performed work on another person's behalf.
- Show current-owner workload separately. Owner reassignment must not reattribute historical activity authorship.
- Corrections are audit events, not additional completed activities. Use corrected current facts in live metrics.
- Do not calculate employee rankings or a composite productivity score.

### Progress and conversion

- Current stage distribution describes present state, not a sequential qualification funnel.
- Use known stage decisions as recorded evidence, without manufacturing missing stage-entry timestamps.
- Lead Cohort Conversion Rate divides distinct cohort Leads with evidenced handoffs by all distinct Leads in that cohort.
- Evaluate cohort progress at the displayed observation time, including handoffs after the intake period.
- Handoff evidence is a recorded conversion event or an evidence-backed, resolved canonical Proposal link.
- A Converted stage label alone is insufficient evidence.
- Retained conversion events remain handoff evidence when downstream links later change.
- Disclose unresolved legacy links. They are evidence gaps, not confirmed failures or guessed handoffs.
- Keep the full cohort denominator visible alongside unresolved-evidence counts.
- An empty cohort yields Not applicable, not zero percent.
- Warn that recent cohorts have had less time to progress.
- Period handoff counts include distinct Leads with authoritative conversion dates inside the selected period.
- An undated canonical link can support cohort handoff evidence but cannot become a dated period conversion.
- Do not infer handoff dates from Proposal creation or Lead editing timestamps.
- Do not divide period handoffs by period intake and describe the result as a conversion rate.
- Show current canonical Proposal status, progress, and Project links only when permitted.
- Do not infer sales wins from conversion, Proposal existence, or Project existence.

### Time to first outreach

- Measure elapsed calendar time from system entry to the earliest evidenced completed outreach occurrence for each cohort Lead.
- Label this Time to first outreach, not Client response time.
- Show the median, nearest-rank 90th percentile, and valid sample count.
- For an even sample, the median is the mean of the two middle observed durations.
- The nearest-rank percentile selects the ordered sample at the rounded-up percentile rank.
- Show cohort count and share without evidenced outreach alongside timing results.
- Disclose missing timestamps, incomplete earlier evidence, and invalid negative intervals.
- Do not replace missing timestamps, clamp negative intervals to zero, or claim complete pre-import history.
- With no valid timing samples, show an unavailable metric and its coverage explanation, not zero duration.
- No service target, business-hours rule, breach score, or employee ranking is introduced.

### Operational risks and source analysis

- Reuse existing definitions for unassigned, untouched, overdue, due today, and No Next Action queues.
- Explicitly label their current-state observation time and effective filters.
- Do not reconstruct historical backlog, historical overdue rates, or time in stage from mutable current records.
- Show source intake volume and evidenced cohort conversion using documented populations.
- Preserve existing source labels without silent normalization or merging. Show missing labels as Unknown source.
- Do not imply advertising efficiency or return without spend evidence.

### Audit evidence and deleted records

- Include available activity, lifecycle, stage, ownership, correction, legacy-review, and conversion evidence.
- Identify evidence type, Lead, source reference, known actor, occurrence time where supported, and recording time.
- Present lifecycle reasons and narrative evidence on demand to authorized readers.
- Expose original and corrected values, correction reasons, correcting actors, and correction times.
- Preserve unknown historical authors, call outcomes, stage-entry times, and assignment facts.
- Do not replace missing historical actors with current owners or the latest editing user.
- Label retained deleted-record evidence clearly. Keep it outside operational cards and performance breakdowns.
- Deletion flags are not reliable deletion events. Do not invent deletion dates or actors from update timestamps.
- Explain that generic enquiry edits, rescheduling, and some historical stage changes lack complete event history.
- This report exposes available evidence; it is not a complete compliance-grade change log.

### Authorization and privacy

- Require both reports:read and leads:read for report access, except for the existing super-admin bypass.
- An unrelated Project Activities report grant is insufficient.
- Require proposals:read for Proposal details and projects:read for Project details.
- Return Restricted when downstream facts are denied, not No Proposal or No Project.
- Lead-side handoff metrics may use Lead evidence without exposing protected downstream fields.
- Enforce permissions server-side on report data, evidence, and download operations.
- Restricted fields must be absent from payloads, hidden markup, tooltips, print content, and exports.
- Excel additionally requires reports:export, except for the existing super-admin bypass.
- Add no automatic permission grants and no new ownership-based access restriction.
- Default Excel excludes notes and narrative reasons, including those embedded in correction history.
- An explicit Include detailed evidence option adds narratives only after the same source and export permission checks.
- Apply the narrative choice consistently to previous and corrected values. Do not export raw nested history objects blindly.
- Render user content as text in the interface and workbook. Do not interpret it as HTML or spreadsheet formulas.
- Do not imply that export permission can prevent browser printing, copying, or screenshots of authorized visible data.

### Superseded Excel and print interface

The earlier interface provided Excel export and a print-ready management summary.
Those controls are superseded and must not appear on Lead outcomes.
The following requirements are historical interface detail; the existing server operations remain unchanged.

- Export the complete applied result rather than only the current page.
- Include summary and methodology, intake register, source breakdown, completed work, and author breakdown.
- Include current-owner workload and current operational exceptions with explicit observation labels.
- Include structured audit events, correction references, and separate retained deleted-record evidence.
- Add detailed narrative evidence only when explicitly requested.
- Include generation time, time zone, applied filters, definitions, coverage, exclusions, and the live-data warning.
- Reconcile workbook summaries with their detailed populations under a consistent data observation.
- Give each export its own generation time. Do not promise equality with an earlier screen observation.
- Use existing authenticated download and Excel-generation conventions rather than adding public download links.
- Print a management summary with metadata, definitions, and material coverage limits.
- Remove navigation and interactive controls from print, and repeat table headings when tables span pages.
- Let users save PDF through browser printing. Do not add server-side PDF generation.

### Current presentation

- Keep the list, filters, matching total, and pagination in one reading order.
- Preserve Lead identity and outcome context at narrow widths and increased zoom.
- Use labelled horizontal scrolling only when the table cannot fit.
- Do not add summary cards or secondary audit, print, or export actions.
- Keep critical controls reachable, preserve table context, and avoid clipping at narrow widths or increased zoom.

## Testing Decisions

The original test inventory below is historical context for the unchanged server operations.
It is not a requirement to restore the superseded interface.

### Current report acceptance

1. The initial range is the current calendar month through today, based on Lead system-entry dates.
2. Results are newest first, with stable ordering for equal system-entry timestamps.
3. Search, custom dates, and the single outcome filter produce the matching total before pagination.
4. Pages contain at most 25 rows and retain the applied filters.
5. Every outcome group follows the documented precedence and evidence rules.
6. Restricted or unresolved downstream evidence, retained-only handoffs, Converted without evidence, and unknown Lead stages remain `unknown`.
7. A Proposal without a Project is Proposal only unless explicitly rejected.
8. A disqualification reason appears only for a current Disqualified outcome.
9. Lead and downstream links respect the existing read grants.
10. Corrections change the current outcome without adding report storage.
11. The former tabs, cards, audit drill-downs, print controls, and export controls are absent.
12. Existing non-cohort evidence modes and server contracts remain unchanged.

### Confirmed seam

The user confirmed one primary automated seam: the authenticated report HTTP interface against disposable MariaDB.
Exercise report data, evidence drill-downs, permission decisions, and Excel downloads through that interface.
Reuse the existing Lead authenticated HTTP integration harness and its real-session setup.
Do not add test-only routes, authentication bypasses, or a parallel integration framework.

A good test proves an externally observable business rule using independent expected values.
Tests should survive changes to query structure, internal helper names, or rendering organization.
Do not assert SQL text, implementation call order, source strings, copied defaults, or mocked response echoes.
Do not duplicate the aggregation algorithm inside assertions.

### Modules and prior art

- Test the Lead reporting module through its report read, evidence read, and Excel download operations.
- Exercise the authorization and narrative-redaction behavior through real authenticated requests.
- Parse returned workbooks and inspect actual cells, data populations, and reconciliation results.
- Use the existing Lead integration harness for disposable MariaDB, migrated fixtures, real login, and scenario isolation.
- Its existing outreach, correction, queue, legacy-review, conversion, and restricted-progress scenarios are relevant prior art.
- Existing Attendance report aggregation tests illustrate literal expected results for distinct populations.
- Existing Employee Report route tests illustrate externally visible authorization responses, not a requirement to mock report data.
- Use independent fixture setup or database reading to establish source evidence and prove report reads do not mutate it.
- Do not use application-generated aggregate queries as the oracle for their own correctness.
- Keep fixtures run-namespaced and isolated. Preserve the harness's safe-target rejection and cleanup behavior.

### Required automated scenarios

1. Work on an older Lead appears in period work without increasing period Lead Intake.
2. System-entry and Enquiry Date counts differ correctly, including missing dates and imports.
3. Boundary timestamps include the selected start and end days but exclude the next calendar day.
4. Multiple activities and downstream links do not multiply distinct Lead counts.
5. No Answer calls count as completed work and outreach, but not successful contact.
6. Sent emails without confirmed replies do not count as successful contact.
7. Notes-only Leads remain untouched under existing queue rules.
8. Scheduled, cancelled, and transferred work obey their respective completed-work and outstanding-work definitions.
9. Correcting a call changes live contact outcomes while keeping the completed activity count unchanged.
10. Occurrence-date work filters and recording-date audit filters produce their separately defined populations.
11. Unknown legacy actors, outcomes, occurrence dates, and stage histories remain unknown and appear in coverage.
12. Reassigning an owner changes current workload without changing activity authorship.
13. Inactive users and unknown authors remain represented rather than disappearing from totals.
14. A cohort handoff after its intake period affects cohort progress but not that period's dated handoff count.
15. A resolved canonical link without a conversion date supports cohort evidence without fabricating a period event.
16. Unresolved links and stage labels alone do not manufacture conversion evidence.
17. Retained conversion events remain evidence when a downstream link changes.
18. Empty cohorts show Not applicable, and timing metrics without valid samples do not show zero duration.
19. Median and nearest-rank percentile behavior uses known literal durations, including even and small samples.
20. Missing and negative outreach intervals produce exclusions rather than guessed or clamped durations.
21. Current risks follow existing queue rules even when the selected reporting period is historical.
22. Source label differences are preserved, and absent labels remain Unknown source.
23. Deleted Leads and their work stay outside operational totals while retained evidence remains inspectable.
24. Missing deletion actor or time stays unknown rather than borrowing update metadata.
25. Anonymous readers receive 401. Missing either required read grant produces 403.
26. An unrelated Project Activities grant does not authorize report access.
27. Independently missing Proposal or Project grants remove the corresponding fields from every output.
28. Restricted downstream context remains distinguishable from no linked downstream record.
29. A report reader without reports:export cannot call the Excel operation directly.
30. The existing super-admin bypass remains valid without individual grants.
31. Default workbooks contain no narrative notes or reasons, including nested original and corrected values.
32. Detailed evidence appears only after explicit selection and valid read/export permissions.
33. User text resembling spreadsheet formulas remains text in the generated workbook.
34. Workbook totals reconcile with exported details across multiple result pages and filtered scopes.
35. Evidence drill-downs retain the populations and filters that produced their selected figures.
36. Invalid filter requests produce explicit errors, not silent empty results or silently ignored closed-vocabulary values.
37. Report and export operations leave operational records and histories unchanged.

### Worked population example

Use a run-isolated fixture with a selected calendar month and the following known evidence.
All named Leads are non-deleted unless stated otherwise.
Only the listed work occurs in that month.

- Lead A was recorded before the month. It has one No Answer call and a dated handoff during the month.
- Lead B was recorded during the month. It has one Connected call and a dated handoff during the month.
- Lead C was recorded during the month. It has one completed note and no handoff.
- Lead D was recorded during the month. It has a resolved canonical Proposal but no authoritative conversion date.
- Lead E was recorded during the month. It has no work or handoff evidence.
- Lead F was recorded during the month and then soft-deleted. It has retained work evidence.

Expected operational results are four Leads recorded, three completed activities, and two distinct Leads with outreach.
Successful contact reaches one Lead.
Two cohort Leads have evidenced handoffs, giving a 50 percent Lead Cohort Conversion Rate.
The dated period handoff count is two, because it includes A and B but excludes undated D.
F appears only in retained deleted-record evidence.
Correcting B's call to No Answer reduces successful-contact coverage to zero without increasing completed work.
These are fixture expectations, not claims of an executed test.

### Browser and delivery verification

- Do not introduce a permanent browser suite for this report.
- Smoke the actual report with real fixture data after implementation.
- Exercise filters, metric drill-downs, evidence narratives, denied access, Excel download, and the print summary.
- Check a narrow viewport, including 320 pixels, and 200 percent zoom for clipping and inaccessible controls.
- Check that printed output preserves metadata, definitions, and coverage while removing navigation and controls.
- Run the report's authenticated integration scenarios against a safe disposable MariaDB target.
- Run the repository verification gate before pushing implementation changes.
- Record actual outputs and coverage limits; unexecuted scenarios are not proof.

## Out of Scope

- New Lead outcome capture or editing workflows; outcomes derive from existing corrected facts.
- External customer portals, tenant isolation, customer-specific sharing, or public report links.
- New Lead intake, ownership, lifecycle, correction, or conversion workflows.
- Immutable issued reports, report-numbering workflows, retained report snapshots, or formal issuance controls.
- Exact reconstruction of what the system knew at any arbitrary historical time.
- Historical backlog, historical overdue rates, or time-in-stage metrics without complete supporting evidence.
- Backfilling missing actors, dates, outcomes, stage history, or deletion events through guesses.
- New actual-receipt capture rules or mandatory Enquiry Dates.
- Source taxonomy changes, automatic label merging, record normalization, or duplicate resolution.
- Service-level targets, business-hours timing, holiday calculations, response breach scores, or employee productivity rankings.
- Sales-win definitions, revenue attribution, invoicing, marketing return, or advertising efficiency calculations.
- A complete compliance-grade audit of every generic edit or task reschedule.
- New business tables, a new event store, a generic reporting framework, or a separate database pool.
- Server-generated PDFs, scheduled email delivery, public downloads, or attempts to prevent screenshots.
- Restoring the superseded audit, print, or export interface to Lead outcomes.
- A new permanent browser-testing framework or broad test-suite restructuring.

## Further Notes

The earlier [Lead Audit and Performance report design](https://github.com/tzevk/accent/blob/HEAD/docs/app/reports/lead-audit-design.md) and specification remain historical records.
The current Lead outcomes operations in this document supersede their interface decisions.
Unchanged server API contracts remain valid for existing callers.

The domain glossary defines Lead, Lead Conversion, Lead Owner, Lead Activity, Lead Correction, Lead Intake, and cohort terminology.
Respect ADR-0031 on legacy evidence and canonical Proposals, and ADR-0032 on the activity log and transactional handoff.
Lead Conversion is Proposal handoff, not Proposal acceptance or a Project start.

The report remains live and correction-sensitive.
It does not create immutable issued reports or new outcome history.

Local documentation changes must be committed before their GitHub file links become available.
