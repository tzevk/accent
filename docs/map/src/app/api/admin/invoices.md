# src/app/api/admin/invoices/ and invoice-list/

**Scope:** client invoice list/create/read/update/delete, number preview, order-balance lookup, PDF download, and the lightweight invoice selector.

Invoices are sales documents, not supplier cost. The supplier register lives under [procurement](procurement.md).

## Entry points

| File                                                                                      | Contract                                                                                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../src/app/api/admin/invoices/route.js)                         | List invoices and stats; create an invoice with a canonical client-order link when `order_uid` is sent. |
| [[id]/route.js](../../../../../../src/app/api/admin/invoices/[id]/route.js)               | Single invoice, update, and soft delete.                                                                |
| [next-number/route.js](../../../../../../src/app/api/admin/invoices/next-number/route.js) | Preview `ATS/I/MON-YY/NNN` for the current month.                                                       |
| [po-balance/route.js](../../../../../../src/app/api/admin/invoices/po-balance/route.js)   | Remaining value of a canonical client order by `order_uid`.                                             |
| [download/route.js](../../../../../../src/app/api/admin/invoices/download/route.js)       | Puppeteer-rendered A4 tax-invoice PDF.                                                                  |
| [invoice-list/route.ts](../../../../../../src/app/api/admin/invoice-list/route.ts)        | Searchable-select rows; maximum 200.                                                                    |

## Authorization

- Collection `GET` / `POST`: `invoices:read` / `invoices:create`.
- `invoices/[id]` `GET` / `PUT` / `DELETE`: `getServerAuth()` only. Any signed-in user who reaches the handler can read or mutate an invoice. Treat this as an existing gap, not a pattern.
- Download: `proposals:read`.
- `po-balance`: `proposals:read`.
- `next-number`: any authenticated user; no resource permission.
- `invoice-list`: `invoices:read`.

## Numbering and the canonical order link

- Numbers are `ATS/I/<MON>/<YY>/<NNN>`. The generator accepts the historical `ATS-I/` prefix when reading.
- A client-supplied number gets a pre-insert duplicate check and a friendly `409`.
- A generated number reads the newest active invoice with `FOR UPDATE`; the unique active-number index is the backstop and a duplicate-key error retries up to five times.
- `next-number` performs the same read without a lock. It is a preview, not a reservation.
- `POST` links a client order by durable `order_uid` through `linkClientInvoice` inside the invoice transaction. The order's client-invoiced rollup and the invoice row commit together; a supplier order is refused and no invoice is left behind ([ADR-0020](../../../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md)).
- Legacy `purchase_orders` text matching is gone from create. A `po_number` without an `order_uid` is display text.
- `PUT` keeps the pre-cutover path alive: when an old row has `po_id`, it restores or adjusts that legacy PO balance. When `order_uid` is present, it applies the total difference to the canonical client order and releases any legacy PO balance the row had consumed.
- `DELETE` reverses the canonical order delta or the legacy PO balance, then soft-deletes the invoice. The active-number generated column frees the number without renaming the row.

## Download document

- `download` uses `puppeteer` with `@sparticuz/chromium` on Vercel and local browser args elsewhere. `maxDuration = 60` covers the cold Chromium inflate.
- `blockNonLocalRequests(page)` prevents the document from fetching arbitrary URLs.
- The template computes CGST/SGST/IGST from `gross_amount` and the stored rates, not from `tax_amount`. `mapInvoiceForTemplate` fills missing rate or fallback fields.
- The legacy PO balance is re-read by `po_id` for the printed document. A canonical `order_uid` is not re-read here, so a canonical-only invoice prints the stored `balance_po_value`.
- The response is `inline` with a sanitized filename. A missing logo is not used; this document has no logo block.

## Workarounds and traps

- `invoices/[id]` has no resource permission check. The authorization lint accepts `getServerAuth`, but that only proves authentication.
- `invoices/[id]` `GET` parses `line_items` / `items`; malformed JSON becomes `[]`.
- The invoice test file predates the canonical order branch. It covers the legacy PO path and soft-delete behavior with a mocked connection; it does not prove canonical links or PDF output.
- The download route uses native `parseFloat` arithmetic for tax and totals. That is existing document behavior, not the money-library rule for new financial code.
- `invoice-list` truncates at 200 without a cursor or total. It is a selector, not a report.
- `po-balance` answers unknown orders with `200` and `exists: false`. Other `OrderError` values become JSON responses with their status; unexpected failures become `500` responses.

## Existing proof

- [invoices/[id]/route.test.tsx](../../../../../../src/app/api/admin/invoices/[id]/route.test.tsx) pins the single-invoice read, legacy PO update/restore, unauthorized write, duplicate `po_number`, and soft delete with mocked SQL.
- No test covers invoice creation, number generation, `po-balance`, `invoice-list`, or the PDF renderer.

## Related context

- [Orders guide](orders/README.md) owns the canonical order store and order direction.
- [Payment ledger](payment-ledger.md) owns client receipts and receivables.
- [ADR-0020](../../../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md) and [ADR-0023](../../../../../../docs/adr/0023-outward-cash-paid-as-dated-movement.md).
