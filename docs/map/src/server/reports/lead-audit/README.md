# src/server/reports/lead-audit

**Scope:** the Lead Audit and Performance report. This folder holds 30 files: filter and period vocabulary, six section readers, evidence union, narrative projection, and the Excel workbook.

The report is a read-only observation of live corrected facts. One call opens one repeatable-read snapshot and reads one database clock. Every section receives that connection, so summaries and detail rows describe the same observation.

## Entry points

| File                                                                                       | Responsibility                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| [index.ts](../../../../../../src/server/reports/lead-audit/index.ts)                       | Public reads: full report, register page, workbook; shared exports            |
| [access.ts](../../../../../../src/server/reports/lead-audit/access.ts)                     | Gate: `reports:read` and `leads:read`, or super-admin                         |
| [filters.ts](../../../../../../src/server/reports/lead-audit/filters.ts)                   | One parser for period, owner, source, stage, priority, search, paging, metric |
| [connection.ts](../../../../../../src/server/reports/lead-audit/connection.ts)             | Read-only REPEATABLE READ snapshot on one pooled connection                   |
| [clock.ts](../../../../../../src/server/reports/lead-audit/clock.ts)                       | Database `CURDATE()`, generation time, session and system zone                |
| [export.ts](../../../../../../src/server/reports/lead-audit/export.ts)                     | Complete export snapshot and ExcelJS workbook                                 |
| [evidence-privacy.ts](../../../../../../src/server/reports/lead-audit/evidence-privacy.ts) | Whitelist projection for exported evidence; narrative opt-in                  |

Routes under `src/app/api/reports/lead-audit/**` parse HTTP, call `canReadLeadAudit`, then pass the user's Proposal and Project grants. `conversion.ts` resolves those two grants again from the user object where the route uses `resolveLeadAuditConversionOptions`.

## Query and snapshot workflow

`readLeadAuditReport(source, downstream)` does this:

1. Validate `view` against `LEAD_AUDIT_VIEWS`.
2. Open `withLeadAuditConnection`: `REPEATABLE READ`, `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`.
3. Read the database clock, then parse the shared filters against `clock.today`.
4. Read intake, work, current state, conversion, timing, audit (only for the audit view), and coverage in parallel on that connection.
5. Merge actor options and add the timing exclusion to coverage.
6. Commit and release.

The register read and workbook export use the same connection wrapper. The workbook reads complete populations, never an HTTP page.

Section helpers accept `DbConnection`; they never release it. `index.ts` owns the connection. `export.ts` owns the export snapshot and calls section readers in parallel on the same connection.

## Date, source, and filter policy

- The database calendar day is authoritative. The browser and Node zones never decide a period boundary.
- Both selected dates are inclusive. Timestamp filters use `>= from 00:00:00` and `< nextDay(to) 00:00:00`.
- Intake has two independent populations: `created_at` for Leads recorded, and `enquiry_date` for Enquiries dated. They are never substituted for each other.
- Work uses `a.occurred_at`. Audit evidence uses the evidence row's recording time. Current state ignores the selected period.
- Source labels compare and group with `BINARY`. `NULL` and `''` form the missing-source group; case and whitespace never merge.
- Closed vocabularies throw `LeadAuditValidationError`. Source labels stay open because they are stored free text.
- `audit-filters.ts` refuses activity/outcome filters combined with a non-activity event type.

## Section map

| Area                | Files                                                                                                                                                                                                                                                                                                                                                                                                                  | What the reader establishes                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Intake and register | [intake.ts](../../../../../../src/server/reports/lead-audit/intake.ts), [register.ts](../../../../../../src/server/reports/lead-audit/register.ts), [sql.ts](../../../../../../src/server/reports/lead-audit/sql.ts), [disclosures.ts](../../../../../../src/server/reports/lead-audit/disclosures.ts)                                                                                                                 | Recorded Leads, dated enquiries, missing dates, source groups, filter options, complete register                         |
| Work                | [work.ts](../../../../../../src/server/reports/lead-audit/work.ts), [work-types.ts](../../../../../../src/server/reports/lead-audit/work-types.ts)                                                                                                                                                                                                                                                                     | One population of completed activities; outreach, successful contact, authors, coverage                                  |
| Current state       | [current-state.ts](../../../../../../src/server/reports/lead-audit/current-state.ts), [current-state-types.ts](../../../../../../src/server/reports/lead-audit/current-state-types.ts)                                                                                                                                                                                                                                 | Present owner workload and five live queues, composed from `src/server/leads/queues.ts`                                  |
| Conversion          | [conversion.ts](../../../../../../src/server/reports/lead-audit/conversion.ts), [conversion-types.ts](../../../../../../src/server/reports/lead-audit/conversion-types.ts), [conversion-filters.ts](../../../../../../src/server/reports/lead-audit/conversion-filters.ts)                                                                                                                                             | Cohort size and evidenced handoffs, dated period handoffs, source cohorts, stage distribution, permission-aware outcomes |
| Timing              | [timing.ts](../../../../../../src/server/reports/lead-audit/timing.ts), [timing-types.ts](../../../../../../src/server/reports/lead-audit/timing-types.ts)                                                                                                                                                                                                                                                             | Database seconds from system entry to earliest completed outreach; median, P90, exclusions                               |
| Audit evidence      | [audit.ts](../../../../../../src/server/reports/lead-audit/audit.ts), [audit-sql.ts](../../../../../../src/server/reports/lead-audit/audit-sql.ts), [audit-filters.ts](../../../../../../src/server/reports/lead-audit/audit-filters.ts), [evidence-filters.ts](../../../../../../src/server/reports/lead-audit/evidence-filters.ts), [audit-types.ts](../../../../../../src/server/reports/lead-audit/audit-types.ts) | Six evidence kinds, recording-time selection, retained deleted evidence, on-demand narrative                             |
| Coverage            | [coverage.ts](../../../../../../src/server/reports/lead-audit/coverage.ts)                                                                                                                                                                                                                                                                                                                                             | Unknown facts, metric exclusions, history limits, deleted counts                                                         |
| Shared vocabulary   | [types.ts](../../../../../../src/server/reports/lead-audit/types.ts), [period.ts](../../../../../../src/server/reports/lead-audit/period.ts), [scope.ts](../../../../../../src/server/reports/lead-audit/scope.ts), [source.ts](../../../../../../src/server/reports/lead-audit/source.ts)                                                                                                                             | Filters, period presets, labels, scope/meta objects                                                                      |

## Evidence and export boundaries

`buildEvidenceUnion` normalizes activities, stage changes, owner changes, corrections, legacy reviews, and conversions. It orders mixed rows by recording time, type, and id. Occurrence time is shown separately and never selects an audit row.

The deleted population is separate. It combines deleted Leads with deleted activity rows, applies no period filter, and exposes no deletion actor or time. `LEAD_AUDIT_DELETION_FACTS` says those facts were never recorded.

The workbook defaults to structured evidence only. `evidence-privacy.ts` names every exported key; source rows are never spread. With narrative included, only the separately read narrative merges into the row. Nested correction values are redacted by the same switch.

`export.ts` reconciles each section summary against its detail rows in a "Reconciliation" block. It is server-only because `exceljs` is a server external package.

## Schema and data boundaries

The report has no Drizzle schema file. It uses raw SQL over the migration-authored schema. `conversion.ts` calls `hasColumn(db, 'proposals', 'rejection_reason')` before selecting that optional column; the helper uses the schema cache.

Downstream Proposal and Project facts follow independent `proposals:read` and `projects:read` grants. Denied fields are absent from the SQL row shape and payload, then shown as Restricted. Restricted is not the same as no record.

## Workarounds and traps

- Current state and deleted evidence ignore the selected period. The payload lists that fact under `ignored_filters`.
- Queue counters count distinct Leads. Overdue and Due today evidence counts scheduled work items, so row totals can exceed Lead counts.
- An empty cohort has a null conversion rate, not zero percent. Timing with no valid samples is unavailable, not zero.
- Negative timing intervals are measured, disclosed, and excluded. They are never clamped.
- Current owner is present-state context. It never becomes an activity author, and the latest editor never replaces an unknown actor.
- The report is not a compliance-grade change log. Generic edits, rescheduling, and some historical stage changes lack event rows.
- `withLeadAuditConnection` uses `START TRANSACTION`; it does not call `beginTransaction`. Keep that form for the read-only snapshot.

## Related context and proof

- [Legacy Lead review and canonical Proposal](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md)
- [Lead activity log and handoff](../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md)
- [Lead queue definitions](../../leads/README.md) are reused by current state.
- [Lead Audit design](../../../../../../docs/app/reports/lead-audit-design.md) and [spec](../../../../../../docs/app/reports/lead-audit-spec.md) hold the report's wider decisions.
- `src/app/reports/lead-audit/api.test.ts` and `page.test.tsx` cover the route and page contracts.
- `e2e/specs/lead-work.spec.ts` and `e2e/specs/lead-conversion.spec.ts` provide end-to-end Lead evidence.
