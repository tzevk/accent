# src/app/api/admin/purchase-orders/ and related procurement registers

**Scope:** supplier-side procurement documents: material/stationery requisitions, the legacy purchase-order register, outgoing purchase orders, outgoing vendor quotations, and supplier invoices with their recognition commands and link review.

The canonical order store is under [orders](orders/README.md); this guide keeps the registers that predate it and the supplier invoice path that feeds company cost.

## Entry points

| Folder and file                                                                                                              | Contract                                                    |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [material-requisitions/route.js](../../../../../../src/app/api/admin/material-requisitions/route.js)                         | List, create, and soft-delete requisitions.                 |
| [material-requisitions/download/route.js](../../../../../../src/app/api/admin/material-requisitions/download/route.js)       | Printable requisition form.                                 |
| [material-requisitions/next-number/route.js](../../../../../../src/app/api/admin/material-requisitions/next-number/route.js) | Preview the next `ATSPL/PUR-###`.                           |
| [purchase-orders/route.js](../../../../../../src/app/api/admin/purchase-orders/route.js)                                     | Legacy list/create/update/soft-delete register.             |
| [purchase-orders/download/route.js](../../../../../../src/app/api/admin/purchase-orders/download/route.js)                   | Printable purchase order.                                   |
| [outgoing-purchase-orders/route.ts](../../../../../../src/app/api/admin/outgoing-purchase-orders/route.ts)                   | Separate outgoing-PO register; list, create, soft-delete.   |
| [outgoing-purchase-orders/download/route.ts](../../../../../../src/app/api/admin/outgoing-purchase-orders/download/route.ts) | Printable outgoing PO.                                      |
| [outgoing-quotations/route.js](../../../../../../src/app/api/admin/outgoing-quotations/route.js)                             | Vendor quotation list and create.                           |
| [outgoing-quotations/[id]/route.js](../../../../../../src/app/api/admin/outgoing-quotations/[id]/route.js)                   | Vendor quotation read, update, soft delete.                 |
| [purchase-invoices/route.js](../../../../../../src/app/api/admin/purchase-invoices/route.js)                                 | Supplier invoice register and cost initialization.          |
| [purchase-invoices/[id]/route.js](../../../../../../src/app/api/admin/purchase-invoices/[id]/route.js)                       | Detail with slices/links; operational edit and soft delete. |
| [purchase-invoices/[id]/commands/route.ts](../../../../../../src/app/api/admin/purchase-invoices/[id]/commands/route.ts)     | `update`, `submit`, `recognize`, `reject`, `cancel`.        |
| [purchase-invoices/[id]/links/route.ts](../../../../../../src/app/api/admin/purchase-invoices/[id]/links/route.ts)           | Confirm or reject a payable-to-invoice cost link.           |
| [purchase-invoices/options/route.ts](../../../../../../src/app/api/admin/purchase-invoices/options/route.ts)                 | Active Project options.                                     |
| [purchase-invoices/input.ts](../../../../../../src/app/api/admin/purchase-invoices/input.ts)                                 | Maps a service-period split from HTTP names.                |

## Material requisitions

- `GET` uses `material_requisition:read`; create uses `:create`; delete uses `:delete`.
- Numbers are `ATSPL/PUR-###`. Generation reads the newest active row with `FOR UPDATE` inside the transaction; the unique number index is the backstop and duplicates retry.
- A caller-supplied `requisition_number` skips the generator.
- `DELETE` is a soft delete and does not check `affectedRows`; deleting an unknown id still returns success.
- `next-number` requires `material_requisition:create`, not `read`. On a database error it returns `success: true` with a timestamp-derived fallback number.
- `GET` and `POST` each call `db.release()` and then release again in `finally`. Pooled connections should be released once.

## Legacy purchase orders

- This is raw SQL over `purchase_orders`, with `(isDelete = 0 OR isDelete IS NULL)`.
- `GET` allows a sort allowlist and NULL-safe ordering for date columns.
- `POST` generates `PO-#####` when no number is supplied, but it has no transaction or row lock around that read. It then upserts by `po_number`: an existing number updates that row, otherwise it inserts.
- `PUT` updates by id and parses `items` back to JSON in the response.
- `DELETE` is a soft delete. Activity logging is fire-and-forget and not awaited.
- A stray `// hello` comment sits above the `GET` try block. It carries no behavior.
- This register is not the canonical order store. Do not use its `po_number` as a reliable identity for new invoice links.

## Outgoing purchase orders

- A separate `outgoing_purchase_orders` table with its own `sr_no` sequence, not `po_number` identity.
- `GET` returns all non-deleted rows with no pagination.
- `POST` requires company, PO number, date, and amount; `net_amount` defaults to amount plus tax. The `sr_no` read uses `FOR UPDATE` in the transaction and retries duplicate-key errors.
- There is no `PUT`; use delete/create to change a row.
- `download` prints an HTML page and supports `?print=true`.
- This file uses `any` and an eslint disable at the top. That is a type-safety exception, not a style to copy.

## Outgoing quotations

- This is a vendor quotation register, not the client quotation flow. It writes `outgoing_quotations`.
- Numbers are `OQ-#####`. Generation reads the newest active row with `FOR UPDATE` in the create transaction; duplicate-key errors retry.
- `GET` paginates and filters by status/search; `POST` requires `vendor_name`.
- `[id]` reads, updates only supplied fields, and soft-deletes. It uses `proposals:*` permissions despite the supplier-facing content.
- There is no PDF or print route in this folder, and no route test.

## Supplier invoices and cost

- Reads and register writes use `purchase_orders:read` / `:create` in the collection, but `purchase_invoices/[id]` uses `proposals:*`. Match the exact handler.
- `POST` acquires the named `accent:purchase_invoices:number` lock with `GET_LOCK(..., 10)`, then mints `PI-#####` and inserts inside the transaction. The lock is released in `finally` before the connection returns.
- The native invoice row and its cost identity are written together through `initializeSupplierCost`. A failure in either rolls both back ([ADR-0020](../../../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md)).
- The invoice carries `financial_version`, `recognition_state`, service-period fields, currency, withholding tax, and optional service-period `splits`. Split totals and tax must match the invoice before recognition.
- `PUT`/`DELETE` refuse recognized cost and versioned financial fields, and check a closed month first.
- Commands are layered: `purchase_orders:update` for the register plus `other_expenses:approve` for recognize, reject, cancel, and any conversion patch.
- A payable's text reference stays a candidate until `links` confirms or rejects it. Confirming records a document-backed link; neither decision creates cost.

## Workarounds and traps

- Three different number policies coexist: `FOR UPDATE` + retry, an app-wide named lock, and an unlocked `ORDER BY id DESC` read. Do not assume one strategy applies to another table.
- `material-requisitions/next-number` swallows read errors and returns a plausible-looking number. Treat it as a preview, not a reservation.
- The legacy purchase-order `POST` upsert can update an unrelated row when the supplied number already exists. That is historical behavior.
- `purchase-invoices` uses native `parseFloat` for `net_amount` in the legacy branch; the shared module handles financial amounts for the cost path.
- `purchase-invoices/[id]` `GET` returns splits, confirmed links, and candidates from the module; a legacy row may have none.
- Closed-month refusal precedes the recognized-state guard. A recognized row in a closed month reports `month_closed`.

## Existing proof

No route tests exist for these files.
The shared supplier-invoice, order, and consumption suites cover the module rules.
The list pages under `src/app/admin/purchase-order/`, `outgoing-purchase-order/`, `material-requisition/`, and `purchase-invoice/` are the consumers.

## Related context

- [Orders guide](orders/README.md) owns the canonical order identity and commitment.
- [Cost-control guide](cost-control.md) owns accruals that supplier invoices replace.
- [Payment ledger](payment-ledger.md) owns payables that link to an invoice's cost.
