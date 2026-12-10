# src/app/admin/invoice

**Scope:** client sale invoices: list, create, and edit. Supplier invoices are a separate route under `purchase-invoice/`.

The document is a GST invoice. Create and edit are full-page forms, not the shared `ResourceFormModal` pattern.

## Entry points

| File                                                                                 | Responsibility                                                              |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/admin/invoice/page.jsx)                         | List, stats, search, PDF download, edit, and soft delete.                   |
| [create/page.jsx](../../../../../../src/app/admin/invoice/create/page.jsx)           | New invoice, company autofill, order linking, line items, GST totals, save. |
| [edit/[id]/page.jsx](../../../../../../src/app/admin/invoice/edit/%5Bid%5D/page.jsx) | Loads an invoice, updates it, deletes it, and attaches documents.           |

## List behaviour

- `GET /api/admin/invoices?search=` returns rows and stats.
- Overdue days are computed in the browser with UTC midnights so a date-only string cannot shift by timezone.
- Download fetches `/api/admin/invoices/download?id={id}`, requires `application/pdf`, then saves the blob.
- Delete warns that the invoice is soft-deleted and its linked PO balance restored.
- Search is server-side on every change; there is no debounce.

## Create and edit

Both forms share the same field set and calculation path:

- Number: `GET /api/admin/invoices/next-number`.
- Client: `/api/companies`; selecting a company fills address, PAN, GSTIN, state, state code, and contact. State code `27` selects CGST+SGST; any other code selects IGST.
- Client order: `/api/admin/orders?direction=client&limit=200&include_cancelled=1`. Selecting one sets `order_uid`, PO number/date, and original PO value from gross or net basis.
- Balance: `/api/admin/invoices/po-balance?order_uid=…` is debounced 400 ms. Edit adds the old invoice total back before subtracting the new total, so an edit does not double-count its own previous value.
- Line amount is `unit × charges`, rounded to two decimals. GST is calculated from the summed gross with `src/lib/money`.
- `validateInvoice` runs before POST/PUT; server errors are extracted through `extractServerError`.
- Create sends computed totals; edit sends the same derived fields and then redirects to the list.

Edit adds `DocumentUpload entityType="invoice"`. Create has no attachment control.

## Workarounds and traps

- Company identity is hard-coded twice: GSTIN `27AAPCA3963L1Z2`, PAN `AAPCA3963L`, TAN `MUMA52321D`, service code `998331`, and the bank block. A change needs both files.
- The signatory differs: create renders `Santosh Dinkar Mestry`; edit renders `Varsha Vasant Mestry`. Treat this as an unresolved inconsistency, not proof of current authority.
- Create initializes a `session` state that is never used.
- The list's `handleDownload` uses `alert` for errors and reads `invoice.total ?? invoice.net_amount`.
- Neither form has a page-level permission gate; the API decides. See [invoice API](../../api/admin/invoices.md).
- `balance_po_value` can be computed from `original_po_value` even when no canonical order is linked. That is a UI fallback, not a server balance guarantee.

## Related context

- [Admin shell](../README.md), [quotation](../quotation/README.md), and [canonical orders](../orders/README.md).
- [Invoice API](../../api/admin/invoices.md) owns numbering, PDF rendering, and PO-balance behavior.
- [Invoice validation and money helpers](../../../lib/README.md).
