# src/app/admin/orders

**Scope:** the canonical order entry and review screen for client and supplier orders, including supplier commitment consumption and the legacy-copy review queue.

This page separates commercial context from incurred cost.
A client order's value is context. A supplier order's value is a commitment. Neither is recognized cost.

## Entry point

[page.jsx](../../../../../../src/app/admin/orders/page.jsx) is the single route. It also hosts the legacy review row component and the supplier commitment controls.

## Register

- `GET /api/admin/orders?include_cancelled=1&project_id=` lists orders. The page also reads `/api/admin/orders/review` for the legacy queue and `/api/projects` for the Project selector.
- `?project_id=` from the Project tab prefills the filter and the create form. The page offers a link back to all orders.
- Record form fields: direction (`client`/`supplier`), order number, counterparty, optional Project, currency (INR/USD/EUR), amount basis (`net`/`gross`/`unknown`), gross/tax/net (not sent when unknown), order date, status, firmness, firmness evidence, source document reference, and remarks.
- `POST /api/admin/orders` creates. Success reports the direction and number and keeps the selected Project and currency.
- The table shows Unknown (currency) when basis is unknown; the page never invents a number.
- Totals are grouped by currency and basis. Unknown-value orders are counted separately and are not folded into totals.

## Detail and supplier commitment

Selecting an order reads `GET /api/admin/orders/{orderUid}` and shows a journal plus `DocumentUpload entityType="order"`.
For client orders it also shows invoiced and remaining value.
For supplier orders it reads `/api/admin/orders/{orderUid}/commitment`.

The commitment panel shows remaining commitment, effective consumption, exceptions, and each consumption row.
Consumption rows carry state, amount, currency, tax basis, and whether they count.

- Record consumption posts to `/api/admin/orders/{orderUid}/consumption` with the selected recognized cost slice, `tax_basis`, both expected versions, reason, and evidence.
- Release posts to `/api/admin/orders/{orderUid}/consumption/release` with the consumption id, version, reason, and evidence. Reason is required.
- Released rows stay visible with their release reason and evidence but are not counted in effective consumption.
- A 403 shows an explicit permission message; no figures are fabricated.

## Legacy review

`GET /api/admin/orders/review` returns queued mappings, canonical orders, and resolved mappings.
Each row shows its legacy store, document number, legacy id, counterparty, amount, review state, and collision candidates.

A decision posts to `/api/admin/orders/review` with `mapping_id`, `decision`, `expected_version`, reason, and evidence.

| Decision       | Extra payload                                                    |
| -------------- | ---------------------------------------------------------------- |
| `classify`     | direction, counterparty, currency, basis, gross/tax/net, project |
| `link`         | `canonical_order_uid`                                            |
| `duplicate`    | `duplicate_of_mapping_id`                                        |
| `insufficient` | none beyond reason/evidence                                      |

A shared document number is a collision candidate, not proof that two copies are the same order.
A resolved or duplicate row stops showing the decision form.

## Workarounds and traps

- There is no page-level permission gate. The API enforces `purchase_orders` plus `other_expenses` for commitment and consumption; see [orders API](../../api/admin/orders/README.md).
- The totals block derives unknown counts from the loaded list, not from a server total.
- `item.orderUid` is the stable key; order numbers are not unique enough for identity.
- `amount_basis: 'unknown'` suppresses all three amount fields on create.
- The commitment load is triggered by the detail direction, so switching direction after load cannot leave a client order's commitment visible.
- Consumption release keeps a historical row. Do not delete it to "free" a slice; use the command.
- Legacy review and canonical order entry share one page but different endpoints. A change to one form rarely affects the other.

## Related context

- [Admin shell](../README.md), [purchase orders](../purchase-order/README.md), [purchase invoices](../purchase-invoice/README.md), and [cost accruals](../cost-accrual/README.md).
- [Orders API](../../api/admin/orders/README.md) owns direction, commitment, consumption, and review semantics.
- ADR-0017 separates incurred cost from commitments.
