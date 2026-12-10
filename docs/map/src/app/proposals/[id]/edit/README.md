# src/app/proposals/[id]/edit

**Scope:** the Proposal editor, its revisioned Quotation workflow, and the quotation section editor. API handlers live under [src/app/api/proposals](../../../../../../../src/app/api/proposals).

## Purpose

Edit the proposal's commercial and delivery sections; maintain a separate draft/revision quotation document without the parent proposal Save touching it.

## Entry points

| File                                                                                                      | Role                                                                                                        |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../../src/app/proposals/[id]/edit/page.jsx)                                     | Tabbed proposal editor, shared small field primitives, follow-ups, and the hidden quotation workflow mount. |
| [ProposalQuotationTab.tsx](../../../../../../../src/app/proposals/[id]/edit/ProposalQuotationTab.tsx)     | Draft, publish, preview, and read saved quotation revisions.                                                |
| [QuotationSectionEditor.tsx](../../../../../../../src/app/proposals/[id]/edit/QuotationSectionEditor.tsx) | One quotation section: rich text, text fields, editable tables, and calculated rows.                        |

## Proposal editor behavior

- The visible tabs are Basic info, Scope of work, Input documents, Deliverables, Software, Mode of Delivery, Revision, Site Visit, Quotation Validity, Exclusions, Commercials, Quotation details, Quotation, Follow-ups, and Discussion.
- `ScheduleForm`, `MeetingsForm`, `FinancialForm`, `HoursForm`, and `ClientLocationForm` still exist and render when their ids are active, but no tab button sets `schedule`, `meetings`, `financial`, `hours`, or `location`. Those sections are unreachable from the current UI.
- Data comes from `GET /api/proposals/:id/detail`; a linked Lead is fetched separately and only fills empty client/description/enquiry fields.
- Save serializes the JSON-shaped fields (`disciplines`, `activities`, hour maps, `commercial_items`, `software_items`, `additional_fields`, …), normalizes ISO dates to `YYYY-MM-DD`, and sends the whole object to `PUT /api/proposals/:id`.
- The `quotation_workflow` tab is mounted inside a `hidden` wrapper so its draft state survives tab switches. The header hides “Save Changes” on that tab because the quotation has its own Save draft / Save revision controls.
- Commercials calculate `man_hours × rate` per row and footer totals. Software items can be picked from `/api/software-master`; duplicate ids are rejected.
- Follow-ups use `GET/POST/PUT/DELETE /api/proposals/:id/followups`. The header “Add Follow-up” switches tab and dispatches `openFollowupForm`.

## Quotation workflow

- [ProposalQuotationTab.tsx](../../../../../../../src/app/proposals/[id]/edit/ProposalQuotationTab.tsx) reads `GET /api/proposals/:id/quotation`; a draft is `PUT`, a published revision is `POST` on the same URL.
- A save carries `version` and `expectedRevision`. `409` means someone else changed the quotation; the local edits stay, and “Load latest and discard my edits” is the explicit recovery.
- `422` validation issues are grouped by section and linked into the section navigation. Publishing also preflights locally with `validateQuotationRevision`.
- Saving a revision requires every payment milestone to total exactly 100%. The calculated licensing total from Section 7 feeds Section 17 and is never stored as a duplicate row.
- Revisions are read-only. “New revision” copies the latest saved revision into a draft; drafts have a watermarked iframe preview but no PDF until published.
- The PDF link opens `/api/proposals/:id/quotation/print?revision=N`.
- [QuotationSectionEditor.tsx](../../../../../../../src/app/proposals/[id]/edit/QuotationSectionEditor.tsx) labels generated contenteditable fields, exposes table add/remove rows, adds ₹/% units to headings, and sanitizes read-only rich text.

## Workarounds and traps

- The proposal Save and the quotation Save are separate transactions. Editing a quotation section does not mark the parent proposal dirty.
- `expectedRevision` is the latest saved revision number, not the draft version. A stale tab is expected to conflict.
- The section editor's table column kinds drive alignment and units; adding a column requires the shared schema in [quotation.ts](../../../../../../../src/lib/proposals/quotation.ts), not just this component.
- Basic info's company autocomplete copies only name, id, and industry; it does not overwrite other proposal fields.
- There is no test file in this folder. Proof for the quotation rules lives in [quotation.test.ts](../../../../../../../src/lib/proposals/quotation.test.ts) and [quotation-document.test.ts](../../../../../../../src/lib/proposals/quotation-document.test.ts).

## Related context

- [Proposal detail](../README.md), [Proposals list](../../README.md), [quotation document builder](../../../../../../../src/lib/proposals/quotation-document.ts).
- [ADR-0031](../../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0035](../../../../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md).
