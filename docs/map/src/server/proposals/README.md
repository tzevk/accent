# src/server/proposals

**Scope:** Proposal Quotation persistence and its partial schema mapping. The folder has two files, both covered here.

A Proposal owns at most one editable Quotation draft and an append-only list of numbered revisions. Revision numbers start at 0. Publishing copies the draft content into a revision and removes the draft in one transaction.

## Entry points

| File                                                             | Responsibility                                                                                |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [quotation.ts](../../../../../src/server/proposals/quotation.ts) | Read workspace and revisions; save draft; publish revision                                    |
| [db-schema.ts](../../../../../src/server/proposals/db-schema.ts) | Drizzle mappings for `proposals`, `proposal_quotation_drafts`, `proposal_quotation_revisions` |

Callers live in `src/app/api/proposals/[id]/quotation`, `.../quotation/print`, and the Quotation editor. The route checks Proposal access and passes the authenticated author id.

## Read workflow

`getQuotationWorkspace(proposalId)` returns the Proposal title, the current draft, and revision summaries newest first. The Proposal query gates `isDelete`.

`getQuotationRevision(proposalId, revisionNumber)` reads one saved revision. It joins the live Proposal and returns `null` for a missing, soft-deleted, or malformed reference. The caller owns the separate permission check.

Stored JSON is parsed through `quotationContentSchema`. Invalid JSON or an invalid shape throws; it is not repaired.

## Write workflow

`saveQuotationDraft` and `publishQuotationRevision` share this shape:

1. Validate ids, version, expected revision, and author id.
2. Open a READ COMMITTED transaction with `withTransaction`.
3. Lock the live Proposal row with `FOR UPDATE`. This is the serialization point.
4. Lock or read the single draft and read the latest revision number.
5. Compare the latest revision with `expectedRevision`.
6. Compare the draft version with the caller's `version`; version 0 means no draft exists.
7. Save the draft, or validate and append the next revision.

A mismatch throws `QuotationConflictError`. A structurally valid but incomplete revision throws `QuotationContentError` with issues.

Publishing a revision from an existing draft deletes that exact draft version. Revision rows are never updated afterwards.

## Sanitization boundary

`prepareContentForStorage` sanitizes only prose blocks declared by `quotationSections`. Titles, basis text, table cells, and amounts remain plain text; the renderer escapes them at its sink.

Sanitization can expand text. The sanitized object is parsed again, so a value that grew past a limit cannot be stored and then fail on read. The trust boundary is [ADR-0012](../../../../../docs/adr/0012-rich-text-trust-boundary.md).

## Schema partiality

`db-schema.ts` maps the three tables this module uses. It also maps only `id`, `proposal_title`, and `isDelete` from `proposals`; other Proposal fields live in migrations and raw SQL.

The header states the schema is partial and migrations author the database. Do not treat this file as a push or generation source.

## Cross-folder boundary

Proposal create and edit routes also enforce the Lead link rule. They call two helpers from the Lead folder:

- `assertSingleAuthoritativeLeadLink` refuses a second linked Proposal for one enquiry.
- `refreshLeadProposalState` recomputes the canonical Proposal and conflict flag after a link change or delete.

`assertSingleAuthoritativeLeadLink` locks the Lead row. `refreshLeadProposalState` recomputes the link state. Neither begins or commits a transaction; the Proposal route supplies it. See the [Lead guide](../leads/README.md) and [ADR-0031](../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md).

## Related context and proof

- `src/app/api/proposals/route.js` and `src/app/api/proposals/[id]/route.js` are the cross-folder callers.
- `src/app/api/proposals/[id]/quotation/route.ts` reads and writes Quotations through this module.
- `e2e/specs/quotation.spec.ts` and `e2e/specs/proposal-quotation.spec.ts` exercise the editor flow.
- `e2e/fixtures/proposal-quotation.ts` supplies fixture data.
