# src/app/projects/[id]/edit/tabs

**Scope:** the document registers, meeting tabs, quotation/order/invoice tabs, and the unreachable simple-field commercial tabs in the project editor.

## Input documents and deliverables

### Documents received

[DocumentsReceivedTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsReceivedTab.jsx) is the canonical `documents_received` tab. Rows have date received, description/document name, drawing number, revision, unit/quantity, sent by, and remarks.

- The add row requires a description and defaults the date to today.
- Dates pass through `normalizeDate` on input and display.
- Adding focuses the description field for rapid entry.
- The parent saves the rows as `documents_received_list` under the `documents_received` section.

### Deliverables issued

[DocumentsIssuedTab.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsIssuedTab.tsx) is the canonical `documents_issued` tab.

- The table has 15 columns: serial, document number, discipline, category, deliverable name, description, revision, status, planned date, actual date, prepared by, checked by, approved by, client approval, and remarks.
- Categories come from `GET /api/masters/deliverable-categories` through TanStack Query. A stored category not in the master is preserved in the edit select.
- Status codes are `IFI`, `IFR`, `IFA`, `IFD`, and `IFC`, with full labels in the select and a badge in display mode.
- A row is either displayed as text or switched into edit mode with the pencil button. Only one row edits at a time. Changes update parent state; Update Project saves them.
- Changing the status to `IFI` or `IFR` fills an empty `checked_by` with the session user, but only when that signature field has `edit` permission. Changing to `IFC`, `IFD`, or `IFA` fills an empty `approved_by`, under the same permission rule.
- Adding a row fills `prepared_by` with the session user when that field is editable and the input is empty.
- Signature permissions are read from `projects.sections.documents_issued.fields.<field>.permission`. An unset field defaults to `edit`; a super admin gets `edit` for all four. `view` and `hidden` both disable the input.
- [DocumentsIssuedTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsIssuedTab.test.tsx) pins display/edit mode, delete, status auto-fill, permission gating, and the category master query.

### Legacy input-document tabs

[InputDocumentsTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/InputDocumentsTab.jsx) edits the older `input_document` JSON string. Its category selector switches the lot/sub-lot value, and every cell change serializes the whole list back into `form.input_document`. The `input_documents` id aliases to `documents_received`, so this component is not reachable through the tab strip.

[DocumentationTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentationTab.jsx) is another legacy renderer. It adds text or uploaded image/SVG documents to `input_document` through `/api/uploads`. Thumbnails are rendered from the returned URLs. The `documentation` id is not in the registry, so it is also unreachable.

The canonical Input Document view uses `documents_received_list`; `input_documents_list` and `input_document` remain legacy load fallbacks. Do not add new behavior to either legacy tab without checking the canonical register.

## Meetings

[MeetingTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/MeetingTab.jsx) is the canonical `minutes_internal_meet` tab. It holds two local lists:

- Project Kickoff Meetings, numbered `KOM-001`, `KOM-002`, and so on from the current list length.
- Internal Project Meetings, numbered `IOM-001`, and so on.

Both tables edit meeting number, date, title, organizer, client representative, location, points discussed, participants, and a MOM attachment. Points and participants are reformatted into bullet lines on blur. Adding a meeting accepts an empty title. Deleting a row and removing a MOM attachment only change local state until Update Project; the MOM file itself is uploaded immediately.

MOM upload posts multipart form data to `/api/projects/mom-upload` with a 10 MB client limit and accepts PDF, Word, Excel, PowerPoint, image, and text files. The returned metadata is stored in `mom_document` on the row.

[MeetingsTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/MeetingsTab.jsx) is a different, unreachable tab: it binds simple `kickoff_meeting`, `in_house_meeting`, and two date fields in the main form. It has no structured meeting rows and no MOM upload.

## Commercial tabs

### Quotation

[QuotationTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/QuotationTab.jsx) is read-only. It shows the synced quotation number, date, client, enquiry, amounts, and scope items when `form.proposal_id` exists. The Edit & Download button opens `/admin/quotation/<proposal_id>/edit?source=proposal` in a new tab when the actor has quotation update permission. Amount parsing uses `parseFloat`; this is legacy presentation code and not a model for new money calculations.

### Purchase orders

[PurchaseOrderTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/PurchaseOrderTab.jsx) is a thin wrapper around `@/components/ProjectOrdersPanel`. It shows the canonical orders for the project through `/api/admin/orders?project_id=...`; client and supplier totals stay separate, and unknown values stay unknown. `canManageOrders` is the purchase-order update permission. The old ambiguous `project_purchase_orders` editor and `project_invoices.tab_type = 'purchase_order'` rows are not used here.

### Invoices

[InvoiceTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/InvoiceTab.jsx) is the project invoice register.

- It filters out rows whose `tab_type` is `purchase_order`, so legacy order rows do not appear as invoices.
- Fields include company, city, invoice number, date, amount, project number, expense head, payment, overdue days, purchase description, and remarks.
- Add/update posts to `/api/projects/[id]/invoice`; delete uses the same endpoint with `invoiceId`.
- The parent fetches invoices when the tab opens and fills the next invoice number when the field is empty.
- The summary uses `parseFloat` sums for display and computes an average overdue count. It is presentation arithmetic, not the billing source of truth.

### Unreachable simple-field tabs

[CommercialTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/CommercialTab.jsx), [ProcurementTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProcurementTab.jsx), [ConstructionTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ConstructionTab.jsx), [RiskTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/RiskTab.jsx), and [CloseoutTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/CloseoutTab.jsx) are controlled by the parent form's `handleChange`. Their ids are absent from `PROJECT_TABS`, so they are not reachable. They remain useful as field inventories only.

## Traps

- `documents_received` is the canonical input register even though its label is "Input Document". `input_documents` is an alias, not a second live register.
- The issued-deliverable auto-fill uses the session user's display name. A user without the matching field permission sees a disabled input and no auto-fill.
- Quotation and invoice panels use `parseFloat`; do not reuse that pattern for new financial code. Use `src/lib/money.ts`.
- The MOM remove button clears the row's metadata only. It does not delete the uploaded file.
- Meeting numbers derive from the current array length, so deleting a middle meeting can produce a duplicate number on the next add.
- `PurchaseOrderTab` uses the real orders panel, but the page-level canManage flag comes from the purchase-order permission, not project content edit.
- The legacy `InputDocumentsTab` writes `input_document` as a JSON string on every keystroke. The canonical register saves a structured list only on Update Project.

## Related context

- [Tab inventory](README.md) and [activity/team tabs](activity-and-team.md).
- [Edit workspace](../README.md) and [view workspace](../../README.md).
- [ADR-0017: incurred cost and commitments are separate](../../../../../../../adr/0017-project-incurred-cost-and-commitments-are-separate.md) and [ADR-0020: supplier invoice recognition](../../../../../../../adr/0020-supplier-invoice-recognition-single-cost.md).
- [Project tab registry](../../../../../../../../src/lib/project-tabs.js) and [coding rules](../../../../../../../../CODING_STANDARDS.md).
