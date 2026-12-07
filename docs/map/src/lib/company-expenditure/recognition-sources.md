# src/lib/company-expenditure/recognition-sources

**Scope:** the cost-bearing stores and the source-specific rules that feed the monthly reconciliation.

Every source follows the shared recognition contract. This guide records what each store adds.
Start with the [folder guide](README.md) for the domain model and invariants.
Canonical decisions live in [ADR-0018](../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md) through [ADR-0021](../../../../../docs/adr/0021-petty-cash-funding-and-spending.md).

## Shared source seam

[`sources.ts`](../../../../../src/lib/company-expenditure/sources.ts) owns three things:

- `registerCostIdentity` writes the one `role='cost'` row in `financial_cost_links`.
- `linkCostReference` records foreign roles: `liability`, `receipt`, `settlement`, `funding`, `mirror`, `split`, `replacement`.
- `resolveCostReference` and `resolveCostSlices` read a cost through its registered adapter. A failed resolution is never a new cost.

Adapters are registered from the direct-expense module, the supplier module, the accrual module, the petty-cash module, and the other-expense module.
Adapters that can address one month implement `loadSlices`; a source without slices refuses consumption rather than guessing a period.
[`journal.ts`](../../../../../src/lib/company-expenditure/journal.ts) appends to `financial_cost_events`. [`coverage.ts`](../../../../../src/lib/company-expenditure/coverage.ts) declares every report source; all seven declarations are currently `wired`.

## Source comparison

| Source             | Store and identity                                                  | Month addressing                                            | Distinct rule                                                         |
| ------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- |
| Direct expense     | `expenses`, `EXP-#####`, `cost-<uuid>`                              | `recognition_period`, else `expense_date`                   | The register's status is separate from recognition state              |
| Supplier invoice   | `purchase_invoices`, `cost-<uuid>`, plus `supplier_invoice_periods` | Split period when slices exist, else invoice period or date | One liability is one cost; slice totals must match before recognition |
| Cost accrual       | `cost_accruals`, `ACR-#####`, `cost-<uuid>`                         | `recognition_period` only                                   | Received work is evidence; an unused PO balance is not                |
| Other expense      | `other_expenses` UUID, `OEX-#####`, `cost-<uuid>`                   | Recognition period, else bill/voucher date                  | Receipt copies are references, never cost                             |
| Petty cash spend   | `petty_cash_expenses` UUID, `PCX-#####`, `cost-<uuid>`              | Recognition period, else bill date                          | Spending creates cost; a linked receipt settles another cost          |
| Petty cash funding | `petty_cash_expenses` funding row                                   | Cash date                                                   | `fund-<voucherId>` is cash movement, never cost                       |
| Settlement         | `financial_settlements`, `settle-<uuid>`                            | `settled_on`                                                | Dated cash only; never creates cost                                   |
| Supplier order     | `orders`, `ord-<uuid>`                                              | Journal act dates                                           | Commitment, never incurred cost                                       |
| Payroll            | `payroll_slips`, frozen allocations                                 | Slip month                                                  | Recorded employer cost only when the run is locked                    |

## Per-source notes

### Direct expense — `commands.ts`

`recordCost` mints the number under a row lock and retries a duplicate-number race only when it owns the transaction.
A caller that speaks the register shape supplies net amount; gross becomes net plus tax.
A caller that states gross keeps it.
Classification and Project must agree: `project` requires `project_id`; overhead and unallocated forbid it.
Nature defaults to `operating`; tax defaults to `unresolved`.
`executeCommand` locks the row, checks the closed month, checks version and transition, then applies the patch.
`recognize` runs the shared blockers and computes the recognized amount. `reject` and `cancel` require a reason.
Changing the currency pair never inherits the stored conversion triple; a convertible new pair needs fresh rate, date, and evidence in the same command.
A revision update may correct a recognized cost in place, but the corrected figures must still pass the blockers.

### Supplier invoice — `supplier-invoices.ts`

`initializeSupplierCost` attaches the identity to an already inserted invoice and refuses a second initialization.
A split invoice needs `service_period_end` per slice and non-negative amounts and tax. Slices are sorted by period and start date before insert.
Recognition refuses `split_total_mismatch` and `split_tax_mismatch`; each slice's recognized and converted amounts are frozen at recognition.
Withholding tax is stored on the invoice and never reduces cost.
`decideSupplierLink` confirms or rejects a text match between a payable and the invoice. A confirmed link also sets `payment_payables.cost_uid`.
Cancelling an invoice releases its live accrual replacements in the same transaction, then the consumption composer re-records the restored accrual remainder.
A revision cannot restate a split invoice's slices; that correction travels through the ordinary command path.

### Cost accruals — `accruals.ts` and `accrual-consumption.ts`

Accruals accept `received_work` or `supported_estimate` evidence. `purchase_order` is refused at capture and recognition with `po_balance_not_evidence`.
There is no bill date: the period comes only from the service period.
`ACCRUAL_ADAPTER.loadSlices` returns the remaining estimate as one slice. It scales gross and tax by `recognized / (recognized + replaced)` so consumption follows the unreplaced part.
A replacement locks the invoice first and the accrual second. It accepts a matched amount no greater than the remaining estimate, records any estimate-versus-actual difference with reason and evidence, reduces `recognized_amount`, and increases `replaced_amount`.
`accrual-consumption.ts` owns no amount rule. It composes the order lock, the accrual command, and commitment consumption in one transaction. A replacement invoice in another currency leaves its leg unconsumed with an explicit code.
Cancelling a replacement invoice restores the accrual and re-records its order consumption.

### Other expenses — `other-expenses.ts`

A row with `linked_cost_uid` is a receipt copy. It is excluded from every cost read and refused by every command.
A new standalone voucher searches for one same-vendor, same-gross, same-currency recognized cost. A match becomes a `pending_review` receipt link and blocks recognition until a reviewer confirms or rejects it.
Review actions are `confirm_copy`, `reject_copy`, and `unlink_copy`. Confirming requires an already recognized target.
The journal uses the numeric `row_no` because `financial_cost_events.source_id` is an integer. The UUID remains the native identity.
The review query states `COLLATE utf8mb4_general_ci` on the register side because the link table and register use different collations.

### Petty cash — `petty-cash.ts`

Funding is one voucher plus one mirrored credit. `ensureFundingMirror` updates the existing credit instead of inserting a repeat. The pair is linked as `funding` and `mirror`, and no `cost` role is written.
A spend is one cost. If `linkedCostUid` resolves, the row is a settlement: it links with role `settlement` and recognizes no new amount.
A voucher cannot be deleted while it funds spending, and its total cannot drop below the spending drawn from it. `pettyCashRegisterRefusal` and `voucherRegisterRefusal` expose these guards to the register routes.
Spend capture guards both the cash date and the recognition month.
The petty-cash summary states cash figures by `transaction_date` and recognized cost by Recognition Period. A single-currency month gets totals; a multi-currency month gets only per-currency rows.

### Orders and commitments — `orders.ts` and `commitments.ts`

An order has one explicit `client` or `supplier` direction. `order_uid` is identity; the document number is display only.
Client orders may carry a client-invoice rollup. Supplier orders feed the commitment section. Client order value is never cost or commitment.
Legacy copies are queued in `order_legacy_mappings`. A versioned, reasoned, evidence-backed decision classifies, links, marks duplicate, or marks insufficient. Legacy rows are never merged or deleted.
Consumption is one native slice per order. `order_consumptions` has a unique active slice key, so two orders cannot consume the same slice.
The amount comes from the source slice, not the request. Gross basis uses gross; net basis uses gross minus recorded tax. Currency and basis must match the order.
Every command locks the order, then the source, and checks both versions. A correction is release plus re-record.
The rollforward reconstructs eligibility and cancellation from `order_events`, never from `created_at` or the current status. An unprovable act is disclosed as `unsupported_timing` and kept out of month buckets.

### Dated cash — `cash.ts`

Settlements target a cost or a payroll slip. A payroll `payment` settlement is refused because the mark-paid control owns payouts. A petty-cash spend is refused as a settlement target because the spend is already the movement.
A settlement's currency must equal the target currency; no cross-currency settlement exists.
A supplied `settlement_uid` is an idempotency key. Updates and cancellations are versioned and keep history.
The cash section counts recorded settlements, native payroll payouts, and dated petty spending. It deduplicates by movement identity, shows funding separately, and builds per-target cover.
Legacy `payment_issues`, undated payable balances, client receipts, and account transfers are disclosed with as-recorded sums and no asserted currency.

### Non-operating balances — `non-operating.ts` and `charges.ts`

A payment or invoice for an advance, deposit, prepayment, or capital item is a balance, not cost.
Only an approved, evidenced period charge makes it cost, in the charge's month and with the source's destination and currency.
One source, month, and basis holds one approved charge. Approved charges may not exceed the source's confirmed balance.
Cancellation is reasoned and versioned, keeps both rows, and restores the balance. Nothing computes a depreciation schedule.

## Traps and proof

- Do not add a second cost table. Sources extend existing registers.
- Do not infer an original currency. A missing currency excludes a row from currency subtotals.
- Do not read a text document number as identity. It is candidate evidence until a review confirms it.
- Do not use `orders.created_at` as a business date. The rollforward reads journal acts.
- The strongest existing proof for these write paths is in route tests under `src/app/api/admin/` and `src/app/api/reports/company-monthly-cost/`. The folder itself tests the pure ranking and presentation helpers and the payroll read.
