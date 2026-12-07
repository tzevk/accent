# src/app/api/reports/lead-audit/

**Scope:** the Lead Audit and Performance report HTTP surface. Each file exposes one report read or evidence read from the same server-side observation.

The report answers: what Lead demand entered, what work happened, what it achieved, what remains current, and what the evidence can actually establish. The page and these routes consume [`src/server/reports/lead-audit/`](../../../../../../../src/server/reports/lead-audit/), which owns filters, SQL, pagination, disclosure, and export.

## Entry points

| Route                                                                                                                    | Section                                          |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| [`route.ts`](../../../../../../../src/app/api/reports/lead-audit/route.ts)                                               | Main report; `view` defaults to `overview`.      |
| [`register/route.ts`](../../../../../../../src/app/api/reports/lead-audit/register/route.ts)                             | Paginated Leads behind one intake figure.        |
| [`coverage/route.ts`](../../../../../../../src/app/api/reports/lead-audit/coverage/route.ts)                             | Data coverage and metric exclusions.             |
| [`audit/route.ts`](../../../../../../../src/app/api/reports/lead-audit/audit/route.ts)                                   | One page of available audit evidence.            |
| [`audit/deleted/route.ts`](../../../../../../../src/app/api/reports/lead-audit/audit/deleted/route.ts)                   | Separately paginated retained deleted evidence.  |
| [`audit/narrative/route.ts`](../../../../../../../src/app/api/reports/lead-audit/audit/narrative/route.ts)               | Narrative for one audit row.                     |
| [`conversion/route.ts`](../../../../../../../src/app/api/reports/lead-audit/conversion/route.ts)                         | Cohort conversion and handoff section.           |
| [`conversion/evidence/route.ts`](../../../../../../../src/app/api/reports/lead-audit/conversion/evidence/route.ts)       | Conversion evidence population and page.         |
| [`current-state/route.ts`](../../../../../../../src/app/api/reports/lead-audit/current-state/route.ts)                   | Current owner workload and five Lead queues.     |
| [`current-state/evidence/route.ts`](../../../../../../../src/app/api/reports/lead-audit/current-state/evidence/route.ts) | Workload or risk-register evidence.              |
| [`timing/route.ts`](../../../../../../../src/app/api/reports/lead-audit/timing/route.ts)                                 | Time to first outreach.                          |
| [`timing/evidence/route.ts`](../../../../../../../src/app/api/reports/lead-audit/timing/evidence/route.ts)               | Timing samples, missing outreach, or exclusions. |
| [`work/evidence/route.ts`](../../../../../../../src/app/api/reports/lead-audit/work/evidence/route.ts)                   | Recorded activities behind a work metric.        |
| [`download/route.ts`](../../../../../../../src/app/api/reports/lead-audit/download/route.ts)                             | Whole-scope Excel workbook.                      |

## Access

- Every JSON route requires `reports:read` **and** `leads:read`, or the super-admin bypass. `canReadLeadAudit` owns the rule; the unrelated `project_activities` field grant is not accepted.
- The download route adds `reports:export`. A reader without it can view the report but cannot download it.
- Proposal details require `proposals:read`. Project details require `projects:read`, and are included only when Proposal details are also allowed.
- Denied downstream facts are absent from the payload, not empty. The narrative route returns a Restricted state with no Proposal or Project fields.
- Narrative text is data. The client must render it as plain text, never as HTML.

## Shared read contract

- The section routes open one connection through `withLeadAuditConnection`, read the observation clock once, and parse the same filter vocabulary with `parseLeadAuditFilters`. The register, work-evidence, and workbook entry points reach the same rules through their domain readers.
- Filters are retained across sections. The current-state section explicitly lists actor and audit filters it ignores, because those figures describe today, not the selected period.
- Operational totals exclude soft-deleted Leads and applicable deleted child rows. Deleted-record evidence is a separate population and never changes an operational total.
- Unknown dates, authors, outcomes, and histories stay unknown. No route infers them from nearby timestamps.
- Pagination totals describe the full filtered population, not the visible page. The export covers the whole applied scope, never one page.
- The routes are read-only. They hold no commands, locks, or writes.

## Route-specific behavior

- The main route reads all sections in parallel on one connection. It accepts `view` keys from `LEAD_AUDIT_VIEWS`; an unknown view is a 422.
- The audit route parses evidence filters, undated evidence, and pagination. It passes `includeProjects` only when `includeProposals` is true, because a Project is reachable only through a readable Proposal.
- The deleted evidence section ignores the selected period: deletion time was not recorded. It still applies the evidence filters and its own pagination.
- The narrative route resolves one `type` and `id` reference. Missing evidence is 404.
- The conversion route validates the conversion-evidence query even though it returns the summary section. The evidence route adds the `cohort` population and an optional `outcome_group` narrowing.
- The current-state evidence route defaults to `group=workload`; `group=risk` requires an existing queue key.
- The timing routes merge the shared filters with timing-specific incoming filters. The evidence route selects samples, Leads without evidenced outreach, or one exclusion population.
- The work evidence route names its population through `metric`: completed work, outreach, successful contact, one activity type, unknown types, undated work, or cancelled work.

## Validation and traps

- Server validation throws `LeadAuditValidationError`, which every route maps to 422 with a `code`. Invalid route ids or missing required references use 400; unavailable evidence uses 404.
- Each section route parses filters itself. Shared behavior depends on every route calling the same parser and clock; do not add route-local defaults.
- `audit/narrative` reads the clock and discards the value. The call keeps the audit connection on the same calendar and connection contract as the other sections.
- The download route sets `Content-Length` from the buffer and `Cache-Control: no-store`. It streams bytes, not a JSON envelope.
- Narrative evidence is opt-in. `include_narrative=1` or `include_detailed_evidence=1` adds notes and reasons to every sheet, including nested correction values. Without it, they are absent.
- [`src/app/reports/lead-audit/api.test.ts`](../../../../../../../src/app/reports/lead-audit/api.test.ts) proves the client URL builder, not the route behavior. Route proof is in the page tests and the report's acceptance records.

## Related context

- [Lead Audit design](../../../../../../../docs/app/reports/lead-audit-design.md) owns the information structure and metric contract.
- [Lead Audit implementation](../../../../../../../docs/app/reports/lead-audit-implementation.md), [audit and coverage](../../../../../../../docs/app/reports/lead-audit-audit-and-coverage.md), [conversion](../../../../../../../docs/app/reports/lead-audit-conversion.md), [current state](../../../../../../../docs/app/reports/lead-audit-current-state.md), [timing](../../../../../../../docs/app/reports/lead-audit-timing.md), [work](../../../../../../../docs/app/reports/lead-audit-work.md), [export](../../../../../../../docs/app/reports/lead-audit-export.md), and [print](../../../../../../../docs/app/reports/lead-audit-print.md) own the section details.
- [ADR-0031](../../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md) and [ADR-0032](../../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md) own the Lead facts the report reads.
- [Lead Audit server modules](../../../../../../../src/server/reports/lead-audit/) hold the filters, SQL, section readers, and workbook builder.
- [Reports API map](../README.md) and [API map](../../README.md) place this area.
