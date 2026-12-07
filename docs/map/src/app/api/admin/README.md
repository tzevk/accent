# src/app/api/admin/

**Scope:** the administrative finance, order, quotation, payment, and project-policy HTTP handlers under `src/app/api/admin/`. The browser pages under `src/app/admin/` are separate consumers.

These handlers are the write and read surface for company money and documents.
Most use route-owned raw SQL; the newer financial controls delegate to `src/lib/company-expenditure`.
Check the exact method: permissions, transaction ownership, and snapshot rules differ between neighboring handlers.

## Entry points

| Area                                                                                                  | Guide or files                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Cash vouchers, funding mirror, print document                                                         | [cash-vouchers/](cash-vouchers/README.md)                                                                                  |
| Company expenditure controls: accruals, budgets, close, revisions, settlements                        | [cost-control.md](cost-control.md)                                                                                         |
| Direct-expense and receipt-copy registers and commands                                                | [expenses.md](expenses.md)                                                                                                 |
| Petty-cash funding and spending                                                                       | [petty-cash-expenses/](petty-cash-expenses/README.md)                                                                      |
| Client invoices, numbering, PDF, order balance, selector                                              | [invoices.md](invoices.md)                                                                                                 |
| Canonical client/supplier orders and commitment consumption                                           | [orders/](orders/README.md)                                                                                                |
| Purchase orders, outgoing POs, outgoing (vendor) quotations, supplier invoices, material requisitions | [procurement.md](procurement.md)                                                                                           |
| Client quotations and standalone quotations                                                           | [quotations.md](quotations.md)                                                                                             |
| Accounts, payees, payment follow-ups, receipts                                                        | [payment-ledger.md](payment-ledger.md)                                                                                     |
| Shared Project Lead policy and access review                                                          | [project-lead.md](project-lead.md)                                                                                         |
| Admin dashboard payload                                                                               | [dashboard-summary/](dashboard-summary/README.md)                                                                          |
| All-users todo list                                                                                   | [todos/route.js](../../../../../../src/app/api/admin/todos/route.js)                                                       |
| Lightweight invoice selector                                                                          | [invoice-list/route.ts](../../../../../../src/app/api/admin/invoice-list/route.ts) (covered by [invoices.md](invoices.md)) |

The only route with no fuller family guide is `todos`: it authenticates with `getCurrentUser` and admits a super admin, `role_key` of `admin` or `super_admin`, or the literal username `admin`. It reads every user's todos and is not a workflow permission check.

## Authorization boundaries

`ensurePermission(request, resource, permission)` is the main gate.
It returns either a `Response` to send or `{ authorized, user }`.
Do not treat the proxy session check as handler authorization; [authentication and security](../../../../../../CODING_STANDARDS.md#authentication-and-security) owns that rule.

| Gate style                                     | Routes                                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ensurePermission` with `other_expenses`       | Direct expenses, other expenses, petty cash, cost accruals, cost budgets, financial close, revisions, settlements |
| `ensurePermission` with `purchase_orders`      | Canonical orders, purchase orders, outgoing POs, supplier invoices, order commitment                              |
| `ensurePermission` with `material_requisition` | Material requisitions and their preview/download                                                                  |
| `ensurePermission` with `proposals`            | Client quotations, invoice downloads, payables, receivables, accounts list                                        |
| `ensurePermission` with `admin`                | Payment entries, payment issues, payee list, receipt PDF                                                          |
| `ensurePermission` with `cash_voucher`         | Cash-voucher print download only                                                                                  |
| `getCurrentUser` and manual role checks        | Cash-voucher CRUD, todos, financial-close/revision/settlement dual-resource checks, dashboard                     |
| `getCurrentUser` only (any session)            | Cash-voucher, invoice, and quotation next-number previews                                                         |
| `getServerAuth` only                           | `invoices/[id]` GET, PUT, DELETE                                                                                  |

Deliberate or inherited differences matter:

- `GET /api/admin/dashboard-summary` is super-admin only, not a resource permission ([ADR-0028](../../../../../../docs/adr/0028-admin-dashboard-data-contract.md)).
- Cash-voucher CRUD admits a super admin or a role whose `code` is `admin`. It does not use a `cash_voucher:*` grant.
- `expenses/[id]` still checks `proposals:*`, while `expenses` and `expenses/[id]/commands` check `other_expenses:*`. This is an existing inconsistency, not a boundary to copy.
- `invoices/[id]` requires only an authenticated session. The collection and download routes additionally check a resource.
- Close, revision, and settlement routes require **both** `other_expenses` and `payroll` read access; writes require the relevant `other_expenses` operation plus `payroll:read`.
- Supplier commitment and order consumption add `other_expenses` read/approve on top of `purchase_orders` access.

## The financial command model

Confirmed cost is `recognition_state = 'recognized'` and nothing else ([ADR-0018](../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)).
A register row has an operational `status`; that status is not recognition.

Every adopted command route follows the same shape:

1. Parse and validate the command and `expected_version` before touching data.
2. Authorize the operation; approval commands generally need `other_expenses:approve`.
3. Run the domain command, which checks the version and allowed transition.
4. Append one immutable journal row and advance `financial_version`. The journal is source-specific: `financial_cost_events`, `project_cost_budget_events`, `financial_settlement_events`, or `financial_revision_events`.
5. Return a conflict on a stale version; write nothing on refusal.

Register edits refuse financial fields with `422 financial_fields_versioned`.
Recognized cost cannot be edited or deleted through a register; it must be cancelled through a command.
A closed month refuses ordinary writes with `409 month_closed`.

The shared implementation lives in [src/lib/company-expenditure](../../../../../../src/lib/company-expenditure/index.ts), not in these route files.
Routes pass HTTP field names into its typed inputs and map `CostError`/`OrderError` to JSON.

## Snapshots and freezes

- Financial close stores an immutable month snapshot; ordinary writes stop and only revisions change live figures ([ADR-0024](../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md), [ADR-0025](../../../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md)).
- Payroll finalization freezes the validated roster and employer-cost allocations. Those rules live under [payroll/runs/](../payroll/runs/README.md), not here.
- A supplier invoice's service-period slices are frozen at recognition; a payable or receipt copy references the cost identity rather than creating another cost ([ADR-0020](../../../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md)).
- Petty-cash funding is one event; a repeated mirror update must not add a second funding row ([ADR-0021](../../../../../../docs/adr/0021-petty-cash-funding-and-spending.md)).
- Dated settlements are movements against a cost or payroll slip; they do not create a cost ([ADR-0023](../../../../../../docs/adr/0023-outward-cash-paid-as-dated-movement.md)).

## Implementation notes

- These routes are overwhelmingly raw `mysql2` SQL through `dbConnect()`. The extraction into `company-expenditure` changed ownership and transaction boundaries, not the query style. Leave existing SQL unchanged unless the task requires changing it; new application queries follow the Drizzle rule in [database and data invariants](../../../../../../CODING_STANDARDS.md#database-and-data-invariants).
- Connection cleanup is inconsistent: older routes call `connection.end()`, pooled routes call `release()`. Both appear in this tree. Do not copy `end()` into a pooled route.
- `START TRANSACTION` / `COMMIT` strings appear beside `beginTransaction()` helpers. Preserve the transaction that owns the row locks in each handler.
- Number minting uses several serialization strategies: `FOR UPDATE` plus retries, a named `GET_LOCK` for supplier invoices, and some unguarded reads. The unique active-number indexes are the backstop.
- Soft-delete conventions mix `isDelete = 0`, `isDelete IS NULL`, and deleted-at columns. Match the table's existing convention.

## Existing proof

Admin route tests are sparse: [dashboard-summary/route.test.ts](../../../../../../src/app/api/admin/dashboard-summary/route.test.ts), [invoices/[id]/route.test.tsx](../../../../../../src/app/api/admin/invoices/[id]/route.test.tsx), [project-lead-access-review/route.test.ts](../../../../../../src/app/api/admin/project-lead-access-review/route.test.ts), and [project-lead-policy/route.test.ts](../../../../../../src/app/api/admin/project-lead-policy/route.test.ts).
They assert permissions, response shapes, and a few invariants with a mocked database; they do not prove SQL, locks, or document rendering.
Most financial behavior is exercised through the shared module's own suites and report tests.

## Related context

- [Company expenditure implementation](../../../../../../docs/app/reports/company-expenditure-implementation.md) owns the cross-route financial design and authorization table.
- [Company expenditure library](../../../../../../src/lib/company-expenditure/index.ts) owns recognition, close, revision, cash, and budget rules.
- [Payroll API](../payroll/README.md) owns run locks and slips that these routes read or settle.
- [Coding standards](../../../../../../CODING_STANDARDS.md) and [glossary](../../../../../../GLOSSARY.md) own implementation rules and vocabulary.
