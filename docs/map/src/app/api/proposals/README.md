# src/app/api/proposals/

**Scope:** the Proposal HTTP surface: list and detail reads, create/update/delete, conversion to a Project, follow-ups, approvals and versions, the durable Quotation workspace, print/PDF rendering, and Word/HTML export.

This is the editable Proposal surface. It also enforces the canonical Lead link introduced by [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md).

## Entry points

| Route file                                                                                                   | Use                                                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| [`route.js`](../../../../../../src/app/api/proposals/route.js)                                               | `GET` all proposals; `POST` create one.                                                                     |
| [`list/route.js`](../../../../../../src/app/api/proposals/list/route.js)                                     | List-page payload with status stats and a 30-second private cache.                                          |
| [`[id]/detail/route.js`](../../../../../../src/app/api/proposals/%5Bid%5D/detail/route.js)                   | Single-proposal payload with parsed JSON fields and a 15-second cache.                                      |
| [`[id]/route.js`](../../../../../../src/app/api/proposals/%5Bid%5D/route.js)                                 | `GET` detail; `POST` convert to Project; `PUT` partial save; `PATCH` small field set; `DELETE` soft delete. |
| [`[id]/followups/route.js`](../../../../../../src/app/api/proposals/%5Bid%5D/followups/route.js)             | Proposal follow-up CRUD.                                                                                    |
| [`[id]/approvals/route.js`](../../../../../../src/app/api/proposals/%5Bid%5D/approvals/route.js)             | Approval read/append.                                                                                       |
| [`[id]/versions/route.js`](../../../../../../src/app/api/proposals/%5Bid%5D/versions/route.js)               | Version read/append.                                                                                        |
| [`[id]/quotation/route.ts`](../../../../../../src/app/api/proposals/%5Bid%5D/quotation/route.ts)             | Durable quotation draft, immutable revisions, revision read.                                                |
| [`[id]/quotation/print/route.ts`](../../../../../../src/app/api/proposals/%5Bid%5D/quotation/print/route.ts) | Server-rendered Chromium PDF for one saved revision.                                                        |
| [`convert/route.js`](../../../../../../src/app/api/proposals/convert/route.js)                               | Older conversion entry point with a `project_scope` insert.                                                 |
| [`export/route.js`](../../../../../../src/app/api/proposals/export/route.js)                                 | DOCX-template or HTML export.                                                                               |
| [`pdf/route.js`](../../../../../../src/app/api/proposals/pdf/route.js)                                       | Annexure PDF with `@react-pdf/renderer`.                                                                    |

## Permissions

| Operation                                         | Grant               |
| ------------------------------------------------- | ------------------- |
| List and detail reads                             | `proposals:read`    |
| Create                                            | `proposals:create`  |
| Update, `PATCH`, follow-up writes, version append | `proposals:update`  |
| Delete and follow-up delete                       | `proposals:delete`  |
| Convert to Project, approval append               | `proposals:approve` |
| Approval read, quotation read, print, PDF, export | `proposals:read`    |
| Quotation draft and revision writes               | `proposals:update`  |

Conversion from a Lead is authorized by the Lead route, not here: it requires `leads:convert`, `leads:update`, and `proposals:create`.

## Canonical Lead-link rules

- `POST /api/proposals` and `PUT /api/proposals/[id]` reject a body carrying `canonical_lead_id` with 409 `proposal_link_conflict`. The link is owned by the Lead handoff, not by a client field.
- A create with `lead_id` opens a transaction, calls `assertSingleAuthoritativeLeadLink`, inserts, then refreshes the Lead's canonical Proposal and syncs the link. A create without a Lead link performs the insert outside a transaction.
- A `PUT` writes `lead_id` only when the request carries it, so an unrelated edit cannot drop the link. A changed link is checked and both the old and new enquiries are refreshed inside one transaction.
- `DELETE` clears `canonical_lead_id`, soft-deletes the Proposal, and refreshes the linked enquiry. The statement assumes the `canonical_lead_id` column exists.
- The Lead handoff in [`src/server/leads/conversion.ts`](../../../../../../src/server/leads/conversion.ts) is the canonical create path. It owns the Proposal, Lead stage, conversion evidence, and work transfer in one transaction.

## Save and legacy branches

- `POST /api/proposals` maps a large legacy field set into an explicit column list. It normalizes `pending` to `DRAFT`, uppercases status and priority, mirrors `lead_id` into `enquiry_no`, and fills long default billing, confidentiality, and general-terms text when the body omits them. A column/value length guard throws before SQL.
- `PUT /api/proposals/[id]` introspects `INFORMATION_SCHEMA.COLUMNS` for the connected schema, then pushes only existing columns. It treats empty strings as `NULL` for numeric columns and strips time from date fields. A body with no recognized column returns 400.
- `PUT` also owns rejection reasons: a `rejection_reason` is accepted only when the column exists, capped at 2000 characters, and cleared when a later status is not `REJECTED`. Without the column, a supplied reason returns 503.
- `PATCH` accepts only `discussion`, `notes`, `status`, `priority`, and `progress`; a status change clears `rejection_reason` when that column exists.
- The old `POST /api/proposals/[id]` conversion is still the path the Proposal pages call. It loads the Proposal, allocates the next `serial_MM_YYYY` project code, builds a project insert from live column metadata, copies scope-like fields, marks the Proposal `CONVERTED`, and falls back to the latest project row when the new row cannot be read. It does not use a transaction and does not refuse an already-converted Proposal.
- `POST /api/proposals/convert` is a parallel older entry point. No current page under `src/app/proposals` calls it. It inserts the Project, a `project_scope` row, and the Proposal update in one transaction, and accepts a numeric `id` or a string `proposal_id`.
- Approvals and versions are best-effort: when the backing table is missing or the insert fails, the routes still return 201 with an "accepted (no backing table)" message. A 201 there does not prove persistence.

## Quotation workspace

- [`quotation/route.ts`](../../../../../../src/app/api/proposals/%5Bid%5D/quotation/route.ts) is the current quotation surface. It is separate from the legacy `project_quotations` table.
- `GET` returns the single draft, the revision summaries, and the Proposal title prefill. `GET ?revision=N` returns one immutable revision.
- `PUT` saves the draft. `POST` publishes the next immutable revision and removes the draft in the same transaction.
- Every write carries `version` and `expectedRevision`. A stale draft or a changed latest revision is 409; incomplete content is 422 with issues; an invalid proposal id is 400.
- Content is sanitized and validated by [`src/lib/proposals/quotation.ts`](../../../../../../src/lib/proposals/quotation.ts), and commands live in [`src/server/proposals/quotation.ts`](../../../../../../src/server/proposals/quotation.ts).
- The print route renders only a stored revision. It requires `proposals:read`, disables caching, sets a 60-second duration, and returns `application/pdf`. A missing revision is 404; a render failure is 500.

## Exports and rendering

- The Annexure PDF route reads one Proposal or all Proposals, loads `public/accent-logo.png`, and renders each page with hardcoded terms and a number-to-words total. `?all=true` exports every non-deleted Proposal; without `id` or `all` it returns 400.
- The export route prefers `public/templates/proposal_format.docx`, then `public/proposal_format.docx`, when a single `id` is supplied. It renders through `docxtemplater`, falls back to XML paragraph injection, and finally emits an HTML `.doc` table.
- The export route releases its pool connection inside a JSON-field parse branch and has no outer `finally`. Treat it as a legacy path with a fragile connection lifecycle, not a model for new exports.
- The Quotation print and the Annexure PDF are different renderers and different data sources. Do not assume one includes the other's content.

## Related context

- [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md) owns the one-canonical-Proposal rule.
- [ADR-0032](../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md) owns the Lead handoff.
- [ADR-0012](../../../../../../docs/adr/0012-rich-text-trust-boundary.md) owns rich-text sanitization.
- [ADR-0035](../../../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md) records accepted proposal-pricing design boundaries. It is not proof that these Proposal routes implement that pricing behavior.
- [Proposal pages](../../../../../../src/app/proposals/) and [Proposal server modules](../../../../../../src/server/proposals/) are the client and command layers.
- [Leads API](../leads/README.md) owns the canonical Lead-to-Proposal handoff.
- [API map](../README.md) links the sibling route areas.
