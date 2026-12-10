# src/app/admin/purchase-order

**Scope:** the legacy incoming purchase-order register and its view/edit subroutes. These are not the canonical order ledger in `../orders/` and they do not expose supplier commitment or consumption.

The register stores vendor POs with an amount, tax, net, optional project, status, and remarks.
It is a CRUD surface; the canonical order model owns direction, amount basis, and commitment.

## Entry points

| File                                                                                        | Responsibility                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [page.jsx](../../../../../../src/app/admin/purchase-order/page.jsx)                         | Paginated register, inline add form, stats, filters/sorting, view/edit/PDF/delete actions. |
| [edit/[id]/page.jsx](../../../../../../src/app/admin/purchase-order/edit/%5Bid%5D/page.jsx) | Loads one PO from the list endpoint, edits fields, PUTs the record.                        |
| [view/[id]/page.jsx](../../../../../../src/app/admin/purchase-order/view/%5Bid%5D/page.jsx) | Read-only fields plus project-label resolution and a route to edit.                        |

## Data flow

- `GET /api/admin/purchase-orders` accepts `page`, `limit`, `status`, `sortBy`, and `sortOrder`.
- The edit and view pages also call `GET /api/admin/purchase-orders?id={id}` and then find the row in the returned list. They tolerate a single object or an array.
- Create posts to the same collection with `po_number`, `vendor_name`, `company_id`, `project_id`, dates, amounts, remarks, and `status: 'pending'`.
- Edit PUTs `total` and `subtotal` equal to `po_amount`, and sends the status. View never writes.
- Delete calls `DELETE /api/admin/purchase-orders?id={id}`; the UI calls it "mark as deleted".
- Download opens `/api/admin/purchase-orders/download?id={id}` in a new window.

## Amounts

Net is recalculated in the browser from amount plus tax with `src/lib/money`.
The list displays `po.total` as Amount and `po.net_amount` as Net, falling back to amount plus tax.
The edit page sends both `total` and `subtotal` from the amount field, so a caller must know which column the API treats as authoritative.

## Workarounds and traps

- The Total Tax stat is rendered outside its value `<div>`, so it loses the large-number styling. This is a markup defect, not a design choice.
- Required-field checks are client-side only (`company_name`, `po_number`, `po_date`, `po_amount`); the API may accept or refuse more.
- Add-form project options use `proj.id || proj.project_id`; edit and view compare project ids as strings. Mixed id shapes are handled defensively rather than normalized.
- Edit loads through the collection endpoint. If the collection ever stops returning the unrequested row, the page silently falls back to the first row.
- `window.open` downloads can be blocked; the invoice and quotation families use a blob fallback instead.
- No page-level permission gate. See [procurement API](../../api/admin/procurement.md).
- For canonical client/supplier orders, use [orders](../orders/README.md); do not add commitment logic here.

## Related context

- [Admin shell](../README.md), [outgoing purchase orders](../README.md), and [canonical orders](../orders/README.md).
- [Procurement API](../../api/admin/procurement.md) owns purchase-order, outgoing-PO, supplier-invoice, and material-requisition handlers.
