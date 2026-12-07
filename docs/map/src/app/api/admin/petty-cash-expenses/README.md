# src/app/api/admin/petty-cash-expenses/

**Scope:** the petty-cash ledger, its funding/spending split, and the versioned spending commands. Funding rows originate from cash vouchers; spend rows are the cost-bearing side.

## Entry points

| File                                                                                                        | Contract                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [route.ts](../../../../../../../src/app/api/admin/petty-cash-expenses/route.ts)                             | `GET` the ledger with a running balance, stats, voucher balances, and the funding/spending summary. `POST` records spending through `recordPettyCashSpend`. |
| [[id]/route.ts](../../../../../../../src/app/api/admin/petty-cash-expenses/[id]/route.ts)                   | Single row, operational edit, and soft delete, guarded by the voucher/cost-history rules.                                                                   |
| [[id]/commands/route.ts](../../../../../../../src/app/api/admin/petty-cash-expenses/[id]/commands/route.ts) | `update`, `submit`, `recognize`, `reject`, `cancel` through `executePettyCashCommand`.                                                                      |

The page consumer is [admin/petty-cash-expenses/page.tsx](../../../../../../../src/app/admin/petty-cash-expenses/page.tsx).
Funding is created by [cash-vouchers](../cash-vouchers/README.md), not by this folder.

## Authorization and command model

- All methods use `ensurePermission(petty_cash_expenses, …)`.
- Read is `:read`; capture is `:create`; register edit/delete are `:update` / `:delete`.
- Commands are `:update` for `update` / `submit` and `:approve` for `recognize` / `reject` / `cancel`.
- An `update` that touches a currency or conversion field also needs `:approve`.
- The command route parses the body before authorizing, so an unknown command returns `400`, not a permission decision.
- Every command carries `expected_version`; the module owns the version check and journal append.

Confirmed spending is `recognition_state = 'recognized'` and nothing else.
Register edits cannot change financial fields; they return `422 financial_fields_versioned`.
A recognized row cannot be edited or deleted through the register; use the command path ([ADR-0018](../../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)).

## Funding and spending boundaries

- `entry_kind = 'funding'` is cash into the float. The voucher and its mirrored credit are one event ([ADR-0021](../../../../../../../docs/adr/0021-petty-cash-funding-and-spending.md)).
- `entry_kind = 'spend'` is actual spending and can be a cost. It can also settle another cost through `linked_cost_uid`.
- Only spending draws a voucher down. The voucher-balance query sums `debit_amount` where `entry_kind = 'spend'`; it deliberately excludes the funding mirror.
- `fetchPettyCashSummary` states funding, spending, remaining supported funding, and recognized cost separately.
- A settlement recognizes no new cost: `recognized_amount` stays NULL and the link points at the underlying cost.

## Guards and traps

- `GET` builds a running balance with a window function inside a CTE. Search and `unsettled=true` filters are inside that CTE, so a filtered request's running balance is over the filtered subset, not the whole ledger.
- `GET` uses `db.end()`, not `release()`. The pooled connection is closed after the request.
- `PUT` and `DELETE` open `START TRANSACTION`, read `loadPettyCashGuardRow` under the row lock, check a closed month for both `recognition_period` and `transaction_date`, then call `pettyCashRegisterRefusal`.
- The guard refuses a funding credit edit (it belongs to its voucher), confirmed spending, and spending with recognized history even after cancellation.
- `PUT` looks up the approver's `full_name` when status becomes `approved`; this is register approval, not recognition.
- `GET [id]` does not filter `isDelete`, so a soft-deleted row is still readable.
- The summary is currency-aware; do not add its currencies into one number.

## Existing proof

No route test exists for this folder.
The shared module's petty-cash suites cover funding identity, spending rules, settlement links, and command transitions.
The cash-voucher route's funding behavior is not route-tested either.

## Related context

- [Cash vouchers](../cash-vouchers/README.md) own the funding event and voucher print.
- [Company expenditure implementation](../../../../../../../docs/app/reports/company-expenditure-implementation.md) owns the report-side treatment.
- [ADR-0021](../../../../../../../docs/adr/0021-petty-cash-funding-and-spending.md), [ADR-0023](../../../../../../../docs/adr/0023-outward-cash-paid-as-dated-movement.md).
