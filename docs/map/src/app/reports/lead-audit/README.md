# src/app/reports/lead-audit

**Scope:** the current Lead outcomes page, its query transport, and their tests. The report engine lives in [src/server/reports/lead-audit](../../../../../../src/server/reports/lead-audit/index.ts) and the HTTP route in [src/app/api/reports/lead-audit/conversion/evidence](../../../../../../src/app/api/reports/lead-audit/conversion/evidence/route.ts); both are outside this guide.

## Purpose

List the Leads recorded inside a chosen date range with their latest verified outcome: the downstream Project or Proposal, a disqualification reason, a still-open stage, or an explicit unknown/restricted reading. The page replaced the older multi-section Lead Audit dashboard with one filterable, paginated table.

## Entry points

- [page.tsx](../../../../../../src/app/reports/lead-audit/page.tsx) is the client page. Its default export renders `Navbar` plus a `Suspense` fallback; `LeadAuditReport` reads the URL and remounts `LeadAuditWorkspace` with `key={searchParams.toString()}` so applied filters always match the input state.
- [api.ts](../../../../../../src/app/reports/lead-audit/api.ts) is the report's own query transport, `leadAuditGet`, used for every request.
- The only endpoint the page calls is `/api/reports/lead-audit/conversion/evidence?evidence=cohort`. Row and evidence types come type-only from [conversion-types.ts](../../../../../../src/server/reports/lead-audit/conversion-types.ts), so the server module never enters the client bundle.

## Boundaries and decisions

| Area            | Contract                                                                                                                                                                                                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access          | `hasAccess` requires a signed-in user and either super admin or both Reports read and Leads read. The denied card names both permissions. Queries stay disabled while auth loads.                                                                                                                                                 |
| URL as state    | `from_date`, `to_date`, `outcome_group`, `search`, and `page` live in the query string. Writes go through `window.history.pushState`, not the router, so the page neither reloads nor scrolls. Invalid or reversed dates read as unset; `page` must match `/^[1-9]\d*$/` and is clamped to 1,000,000.                             |
| Initial request | With no URL dates the request omits them and the server's `scope` supplies the preset range; the date inputs then display `evidence.scope`. Applying filters requires both dates, validates them with `isValidIsoDate`, and rejects `from > to`.                                                                                  |
| Outcome filter  | `OUTCOME_GROUPS` is the fixed six-value vocabulary: project, proposal_only, proposal_rejected, disqualified, still_lead, unknown. Unknown values from the URL are dropped.                                                                                                                                                        |
| Row reading     | `RecordedStatus` and `RowDetail` apply one precedence: Project status, then disqualified, then Lead stage, then restricted/unresolved Proposal states, then Proposal status, then the explicit unknown sentences. A rejection reason is rendered only for `proposal_rejected`; a disqualification reason only for `disqualified`. |
| Paging          | `PAGE_SIZE` is 25 and paging is server-side. An empty page with a positive total offers "Go to last available page"; a truly empty result explains the filters.                                                                                                                                                                   |
| Queries         | React Query keys include the applied parameters, `staleTime` is 30 seconds, `retry` is 1, and refetch on focus is off. A `success: false` envelope is surfaced as the load error, with a Retry action.                                                                                                                            |

## Workarounds and traps

- `leadAuditGet` exists because the shared `apiGet` drops the literal string `all` as an "unset" sentinel. Here `all` is real data: a source label, a free-text search term, and the default conversion-evidence population. It builds the query itself and passes the finished suffix to `apiGet` untouched. [api.test.ts](../../../../../../src/app/reports/lead-audit/api.test.ts) pins that `all`, `0`, and `false` survive while empty strings and nulls are omitted.
- The test file proves rejection reasons are plain text: a fixture containing `<strong>` renders as a single span with no child element, and the reason precedes the Proposal link.
- [page.test.tsx](../../../../../../src/app/reports/lead-audit/page.test.tsx) replaces `next/navigation` with a `useSyncExternalStore` over `window.location.search` and notifies it from a wrapped `pushState`, so Back and filter changes are exercised without a router.
- The same test pins the superseded dashboard as absent: the "Lead Audit views" navigation, the "Lead Audit and Performance" / "Cohort progress and handoffs" / downstream headings, Refresh/Print/Export buttons, and the old cohort metric labels must not return. Treat these assertions as the boundary between the old dashboard and this page.
- `statusLabel` humanizes arbitrary status strings (underscores and hyphens to spaces, title case); empty values read "Unknown status", never a blank cell.
- Restricted and unresolved Proposal states have their own sentences. Do not collapse them into "Unknown": the row can carry a Proposal id and still be restricted.

## Files

| File                                                                        | Role                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [page.tsx](../../../../../../src/app/reports/lead-audit/page.tsx)           | Filters, table, outcome/detail readings, paging, access states     |
| [page.test.tsx](../../../../../../src/app/reports/lead-audit/page.test.tsx) | URL/back behaviour, outcome readings, absence of the old dashboard |
| [api.ts](../../../../../../src/app/reports/lead-audit/api.ts)               | `all`-preserving query builder                                     |
| [api.test.ts](../../../../../../src/app/reports/lead-audit/api.test.ts)     | Sentinel and empty-value cases                                     |

## Related context

- Lead cutover and canonical Proposal decisions: [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md); activity log and conversion handoff: [ADR-0032](../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md).
- Server contract: [conversion types](../../../../../../src/server/reports/lead-audit/conversion-types.ts), [period validation](../../../../../../src/server/reports/lead-audit/period.ts), [route](../../../../../../src/app/api/reports/lead-audit/conversion/evidence/route.ts).
- Project conventions: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
