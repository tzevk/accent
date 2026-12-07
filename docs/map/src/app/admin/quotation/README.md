# src/app/admin/quotation

**Scope:** outgoing client quotations that are either owned by a project or standalone, plus the separate `quotation-outgoing/` vendor-quotation register.

A quotation is a long, printable offer: header, scope table, GST totals, terms, and a fourteen-part annexure.
The edit form holds the document; the view route renders the stored rich text safely.

## Entry points

| File                                                                                       | Responsibility                                                                                                           |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| [page.jsx](../../../../../../src/app/admin/quotation/page.jsx)                             | Combined list. Filter by status and source; attach or detach a Project on standalone rows; view, edit, download, delete. |
| [[id]/edit/page.jsx](../../../../../../src/app/admin/quotation/%5Bid%5D/edit/page.jsx)     | Create when `id === "new"`; otherwise load and update project or standalone quotations.                                  |
| [[id]/view/page.jsx](../../../../../../src/app/admin/quotation/%5Bid%5D/view/page.jsx)     | Read-only document with sanitized rich text.                                                                             |
| [quotation-outgoing/page.tsx](../../../../../../src/app/admin/quotation-outgoing/page.tsx) | Vendor quotations via `ResourceFormModal`; UI title says "Quotation (Incoming)".                                         |

The list's Create button opens `/admin/quotation/new/edit?source=quotations`.
There is no literal `new/` folder; the dynamic `[id]` route receives the string `new`.

## List behaviour

- `GET /api/admin/quotations?limit=0` returns both project-owned and standalone rows, with `source` on each.
- Source filter values are `projects` and `quotations`; the row badge distinguishes Project, Attached Project, and Standalone.
- Attaching a project sends `PUT /api/admin/quotations/{id}/project` with `{ projectId }`; detaching sends `null`.
- A project-owned quotation cannot be reassigned; the dialog only links to the project.
- Delete is a hide (`DELETE ...?id={id}&source={source}`), and the confirmation says it can be restored.
- Download uses the PDF blob pattern with a `content-type` guard.

## Create and edit

- `source` comes from the search params, not `window.location`; the comment records a stale-URL 404.
- A new standalone quotation uses `/api/admin/standalone-quotations`; an existing one uses that path with the id.
- Project-source quotations use `/api/admin/quotations?source={source}` for create and `/api/admin/quotations/{id}?source={source}` for read/update.
- New quotations fetch `GET /api/admin/quotations/next-number`. Companies come from `/api/companies?lean=true`.
- Selecting a company fills client name, address, GST number, PAN, and contact.
- Scope rows calculate `amount = qty × rate` and totals through `computeQuotationTotals`.
- The GST rate keeps its raw string while typing so a decimal survives; save parses it.
- The default terms and annexure text live inline in the page. They are initial values, not server defaults.

## View and rich text

`HtmlContent` renders HTML only when a tag is present and always passes it through `sanitizeHtml` (ADR-0012).
Plain text renders with `whitespace-pre-wrap`.
The view numbers the annexure sections 1-14, while the edit form groups them as 11 (billing with sub-terms) and 12 (other terms with 12.1-12.3). The same stored fields are shown in a different grouping.

## Workarounds and traps

- `quotation-outgoing` is not the client-outgoing family; its own header calls it incoming and it uses `/api/admin/outgoing-quotations`. Keep the naming mismatch visible when linking.
- The edit page wraps `RichTextEditor` with `variant="bubble"`; the view page never edits.
- Save and download use `alert` for failures in the edit page.
- Deleting a project-owned quotation is available even though the row's project cannot be changed.
- `source` defaults to `project` on existing rows. A standalone id opened without `?source=quotations` fetches the wrong table.
- No page-level permission gate exists; see [quotation API](../../api/admin/quotations.md).

## Related context

- [Admin shell](../README.md) and [Project edit workspace](../../projects/%5Bid%5D/edit/README.md) where quotations also appear.
- [Quotation API](../../api/admin/quotations.md) owns source tables, numbering, and PDF generation.
- [Quotation totals](../../../lib/README.md) and [sanitizer](../../../lib/README.md).
