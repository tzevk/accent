# src/app/proposals/[id]

**Scope:** the read-only Proposal detail page and its document-generation modals.

## Purpose

Show one proposal's commercial and delivery facts, link back to its Lead, generate a quotation or annexure PDF, and manage versions, approval stages, and follow-ups.

## Entry points

| File                                                        | Role                                                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [page.js](../../../../../../src/app/proposals/[id]/page.js) | Fetch proposal + linked Lead; render detail cards; quotation/annexure builder; versions, approvals, follow-ups. |

## Boundaries and decisions

- Data comes from `GET /api/proposals/:id`; the linked Lead is fetched separately from `/api/leads/:lead_id`. Follow-ups, versions, and approvals have their own endpoints under `/api/proposals/:id/`.
- The page is not guarded by `AccessGuard`. Only Convert is gated, by `proposals:convert`; all other reads and mutations rely on the server.
- Complex JSON fields (`commercial_items`, `planned_hours_by_discipline`, `planning_activities`, `documents_list`) are parsed defensively and render empty on a parse failure.
- Quotation and Annexure are client-built HTML rendered into a hidden container and rasterized with `html2canvas` into a `jsPDF` file. All interpolated user text goes through `escapeHtml`.
- The quotation builder supports work items with quantity × rate totals, registration details, terms, payment details, and a signatory. The annexure builder supports project identity, timeline, budget, scope, deliverables, milestones, risks, assumptions, and notes.
- Approvals post a stage and optional comment, then refresh both history and the proposal's `approval_stage`.
- Version upload reads the file as a data URL and posts it to `/api/uploads` before recording the version row.

## Current defects and traps

- The Convert button calls `setConvertContext({ companyId })`, but no `setConvertContext` or `convertContext` state exists in this file. Clicking Convert throws a `ReferenceError` before the confirmation modal (= no conversion path on this page as written).
- `resetAnnexureForm` writes a different field set (`projectName`, `scope`, `milestones`, …) than the initial `annexureData` (`scopeOfWork`, `scope`, `deliverables`, …). Reset leaves fields undefined/blank rather than restoring the initial labels.
- The page reads as a detail view, yet it also exposes follow-up and approval mutations. Treat the API, not the layout, as the authority.
- Deletes and saves use `alert`/`confirm` rather than inline errors; a failed request is not reflected in the cards.
- `proposal.title` and `proposal.client` are the fields this page renders. The list endpoint also accepts `proposal_title`/`client_name`; do not assume the two endpoints return the same aliases.

## Related context

- [Proposals list](../README.md), [Proposal editor](edit/README.md), [Leads](../../leads/README.md).
- [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0035](../../../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md).
