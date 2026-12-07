# src/app/api/admin/orders/

**Scope:** the canonical client/supplier order store, its versioned operational update, supplier commitment detail, order consumption and release, and the legacy order-copy review.

This folder replaces the free-text `purchase_orders` lookup as the authoritative order identity for new work ([ADR-0017](../../../../../../../docs/adr/0017-project-incurred-cost-and-commitments-are-separate.md), [ADR-0020](../../../../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md)).
The legacy purchase-order register still exists under [procurement](../procurement.md).

## Entry points

| File                                                                                                                   | Contract                                                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/admin/orders/route.js)                                                     | List orders; create one through `createOrder`.                               |
| [[uid]/route.js](../../../../../../../src/app/api/admin/orders/[uid]/route.js)                                         | One order and its journal; versioned `PUT` through `updateOrder`.            |
| [[uid]/commitment/route.ts](../../../../../../../src/app/api/admin/orders/[uid]/commitment/route.ts)                   | Outstanding Supplier Commitment detail: consumptions, exceptions, remaining. |
| [[uid]/consumption/route.ts](../../../../../../../src/app/api/admin/orders/[uid]/consumption/route.ts)                 | Record one recognized cost slice as consumed by a supplier order.            |
| [[uid]/consumption/release/route.ts](../../../../../../../src/app/api/admin/orders/[uid]/consumption/release/route.ts) | Release a recorded consumption with reason and evidence.                     |
| [review/route.js](../../../../../../../src/app/api/admin/orders/review/route.js)                                       | Legacy order-copy queue and a versioned decision.                            |

## Authorization

| Surface                                  | Gate                                                      |
| ---------------------------------------- | --------------------------------------------------------- |
| Order list/read, review queue            | `purchase_orders:read`                                    |
| Create/update order, resolve legacy copy | `purchase_orders:create` / `:update`                      |
| Commitment detail                        | `purchase_orders:read` **and** `other_expenses:read`      |
| Consumption record/release               | `purchase_orders:update` **and** `other_expenses:approve` |

The layered gates are deliberate: order data alone does not open supplier cost, and the financial act needs the expense approval privilege.
A caller missing either privilege gets `403` with no data.

## Canonical order model

- An order has an explicit `direction` (`client` or `supplier`), a durable `order_uid`, a currency, and an amount basis (`gross` or `net`).
- The order stores its own gross, tax, and net amounts. It does not infer one from another.
- `createOrder` and `updateOrder` live in `src/lib/company-expenditure/orders.ts`.
- `updateOrder` requires `expected_version`; a stale version changes nothing.
- The order detail includes an append-only journal. Operational changes are versioned; a replayed request does not write twice.
- Client orders expose `clientInvoicedValue` / `clientRemainingValue`; supplier orders expose commitment consumption. They are not the same rollup.

## Commitment and consumption

- `fetchOrderCommitment` resolves the order, every recorded consumption with its cost state and release evidence, the effective consumption, the remaining commitment, and explicit exceptions.
- A consumption amount comes from the source's frozen recognized slice, never from the request body. The request states the recognized period, tax basis, order version, source version, and optional source.
- A non-recognized source, an unsupported basis, an already-consumed slice, or a stale version fails and writes nothing.
- A correction is release plus re-record. An in-place amount edit is not offered.
- Releasing keeps the row and its history and frees the native slice.
- The consumption transfer composes with accrual replacement: replacing an accrual with an invoice releases the accrual's consumption and records the invoice's slices in one transaction.

## Legacy review

- `GET /orders/review` lists pre-canonical order copies with collision candidates.
- `POST /orders/review` records `decision`, `expected_version`, reason, evidence, and the order fields needed to map or reject the copy.
- A decision never merges or deletes the legacy rows. It records the reviewed identity and keeps the evidence.
- `duplicate_of_mapping_id` and `canonical_order_uid` are the two resolution paths.

## Workarounds and traps

- The UI sends the order UID in the path. `commitment`, `consumption`, and `release` call `decodeURIComponent(uid)`; the detail/update routes pass the raw segment. Use an encoded UID consistently.
- `consumption` parses `expected_version` and `expected_source_version` as numbers but does not validate them before the module; the module owns the refusal.
- `review` passes `mapping_id`, `expected_version`, and `decision` without local type checks. Invalid values surface from the module.
- `[uid]` `PUT` maps a sparse patch; omitted fields stay unchanged. It does not use the `order_uid` from the body.
- The legacy `orders/review` route is not the same as the canonical order list. A legacy decision does not create a canonical order by itself.

## Existing proof

No route tests exist for this folder.
The shared module's order, commitment, and consumption suites own the version, slice, and release rules.
The page at [admin/orders/page.jsx](../../../../../../../src/app/admin/orders/page.jsx) is the integration consumer.

## Related context

- [Procurement guide](../procurement.md) owns legacy purchase orders, supplier invoices, and material requisitions.
- [Invoices guide](../invoices.md) uses `order_uid` for client balance.
- [Cost-control guide](../cost-control.md) owns accruals that can be replaced by invoices.
