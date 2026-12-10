# src/lib/company-expenditure

**Scope:** recognition, reconciliation, close, and revision of company cost; the financial sources that feed them; and the payroll allocation that attributes recorded employer cost to Projects.

This folder is one financial module, not a set of independent helpers.
Every source registers a canonical cost identity and feeds the same reconciliation.
[`index.ts`](../../../../../src/lib/company-expenditure/index.ts) is the public interface.
Routes, report screens, and the Excel export call that interface or the published helpers.
ADR-0018 names an initial export set; later slices extended it. Treat that list as the decision boundary, not a complete export inventory.

## Read in this order

1. [Recognition sources](recognition-sources.md) — direct cost, supplier invoices, accruals, other expenses, petty cash, orders, commitments, and cash.
2. [Payroll and allocation](payroll-and-allocation.md) — recorded employee cost, reconstruction, freezing, and allocation revisions.
3. [Reconciliation, budgets, close, and revisions](reconciliation-and-close.md) — the monthly report, evidence comparison, close snapshot, and correction path.

## Domain model

| Concept                                                                       | Implementation                                   | Canonical statement                                                                                                                                                        |
| ----------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One underlying cost, one row and one `cost_uid`                               | `sources.ts`, each source module                 | [Cost Identity](../../../../../GLOSSARY.md), [ADR-0018](../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)                                    |
| Recognition Period from received work; bill date only as a disclosed fallback | `recognition.ts`                                 | [Recognition Period](../../../../../GLOSSARY.md)                                                                                                                           |
| `recognized` alone is confirmed cost; register status is separate             | `recognition.ts`, `commands.ts`                  | [Recognition State](../../../../../GLOSSARY.md)                                                                                                                            |
| Missing amount is unknown, never zero                                         | `totals.ts`, `records.ts`, every source mapper   | [ADR-0018](../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)                                                                                 |
| Currencies are never added without matching stored conversion evidence        | `currency.ts`, `totals.ts`                       | [ADR-0018](../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)                                                                                 |
| Employee cost comes from recorded payroll, not current salary                 | `payroll.ts`                                     | [ADR-0016](../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md)                                                                                    |
| Incurred cost, supplier commitment, and cash paid stay separate               | `commitments.ts`, `cash.ts`, `reconciliation.ts` | [ADR-0017](../../../../../docs/adr/0017-project-incurred-cost-and-commitments-are-separate.md)                                                                             |
| A closed month freezes figures; only a revision changes them                  | `close.ts`, `revisions.ts`                       | [ADR-0024](../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md), [ADR-0025](../../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md) |

## File map

| Concern                          | Files                                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared primitives                | `errors.ts` (`CostError`), `journal.ts` (past-tense journal vocabulary), `fields.ts` (validation), `currency.ts` (one conversion site), `coverage.ts` (declared source coverage), `totals.ts` (group labels and safe subtotals)                                     |
| Recognition rules and types      | `recognition.ts` (period, tax, state machine, blockers), `types.ts` (the published shape of every payload)                                                                                                                                                          |
| Cost records and source registry | `records.ts` (direct-expense reads and charge reads), `sources.ts` (adapter registry, identity, links, slices)                                                                                                                                                      |
| Monthly interpretation           | `reconciliation.ts` (pure aggregation), `ranking.ts` (comparable window, evidence, ordering), `drilldown.ts` (merged source ledger), `available-cost.ts` and `available-cost.test.ts` (presentation totals that add estimates to confirmed cost), `ranking.test.ts` |
| Approved budgets                 | `budget-records.ts`, `budget-commands.ts`, `budget-comparison.ts`                                                                                                                                                                                                   |
| Non-operating balances           | `non-operating.ts` (pure charge rules), `charges.ts` (versioned period-charge write path)                                                                                                                                                                           |
| Direct cost                      | `commands.ts` (record and versioned command path)                                                                                                                                                                                                                   |
| Supplier cost                    | `supplier-invoices.ts` (invoice identity, slices, links, command path)                                                                                                                                                                                              |
| Other expenses                   | `other-expenses.ts` (voucher register, receipt copies, duplicate review)                                                                                                                                                                                            |
| Petty cash                       | `petty-cash.ts` (funding mirror, spending, settlement links, summary)                                                                                                                                                                                               |
| Cost accruals                    | `accruals.ts` (accrual and replacement chain), `accrual-consumption.ts` (order consumption composition)                                                                                                                                                             |
| Orders and commitments           | `orders.ts` (canonical client/supplier orders and legacy review), `commitments.ts` (consumption and rollforward)                                                                                                                                                    |
| Dated cash                       | `cash.ts` (settlements, native payroll payouts, petty spending, funding, legacy gaps)                                                                                                                                                                               |
| Payroll attribution              | `payroll.ts` (allocation rule, freeze, month read), `reconstruction.ts` (reviewed historical proposals), `allocation-revisions.ts` (append-only allocation corrections), `payroll-draft.test.ts`, `payroll-roster-report.test.ts`                                   |
| Close and correction             | `close.ts` (review, frozen snapshot, open-month guard), `revisions.ts` (versioned correction of closed cost and settlements)                                                                                                                                        |
| Public interface                 | `index.ts`                                                                                                                                                                                                                                                          |

## Financial invariants

- One cost is one source row with one `cost_uid`. Foreign rows link to it through `financial_cost_links` with a role and a review state. Only `confirmed` links count. See `sources.ts`.
- Only confirmed operating cost enters Company Incurred Cost. Non-operating balances and unresolved nature stay outside it. Approved period charges enter in their own month. See `reconciliation.ts`.
- Recognition requires an amount, a classification, a consistent Project, a Recognition Period, and a currency. See `recognitionBlockers` in `recognition.ts`.
- Recoverable tax is excluded only with its evidence. Otherwise gross liability remains cost. Withholding tax never reduces cost.
- A command presents `expectedVersion`, writes one row to the source journal, and updates the version in the same transaction. A stale, repeated, or disallowed command writes nothing. See `commands.ts` and each source command.
- Payroll shares sum exactly to the slip's recorded employer cost. The largest-remainder step and each applied cent are stored. See `allocateEmployerCost` in `payroll.ts`.
- Supplier commitment counts only effective consumption of a recognized cost. Payments and client invoice links never consume it. See `commitments.ts`.
- Outward cash is dated third-party money out. Funding, client receipts, and internal transfers are disclosed apart. See `cash.ts`.
- Close freezes the reconciliation on one transaction connection. Ordinary writes to a closed month fail before state checks or journal writes. See `close.ts`.

## Versions, snapshots, and revisions

- Cost journals: `financial_cost_events`. Budget journal: `project_cost_budget_events`. Payroll journal: `payroll_allocation_events`. Settlement journal: `financial_settlement_events`. Consumption journal: `order_consumption_events`.
- The close writes one `financial_close_snapshots` row per month. The frozen JSON never moves when a revision changes live figures.
- Revisions target direct cost, supplier invoice, accrual, or settlement. They refuse payroll, which uses the allocation revision contract. Split-invoice slice correction, replaced accruals, and several non-cost sources stay outside this workflow; the file comment in `revisions.ts` records the current boundary.
- Revisions re-run the source command, so ordinary validation still applies. Linked order consumptions are released and re-recorded, or released on cancellation.

## Workarounds and traps

- `financial_cost_events.command` is an ENUM of past-tense values. `JOURNAL_COMMAND` in `journal.ts` is the only imperative-to-journal translation. A raw imperative name fails under strict SQL mode.
- `other_expenses.id` is a UUID, but the journal's `source_id` is an integer. That source journals the numeric `row_no`; the UUID remains the native and registry key.
- Stored JSON snapshots may arrive as a string, a Buffer, or an already parsed object. `close.ts` and `revisions.ts` accept all three.
- Budget approval locks the Project row before the budget row, so overlapping approvals serialize. Keep that lock order.
- Supplier split recognition freezes slice amounts onto the inserted row ids, not a later re-read zipped with request order.
- Petty-cash funding is an upsert of one mirror row. The voucher number sequence reads all rows, including soft-deleted ones.
- `DECIMAL(20,10)` rates stay strings. `currency.ts` uses a higher-precision Decimal clone and rounds once to cents.
- `sourceSummaries` lists only direct expense, supplier invoice, and cost accrual. Monthly totals include every wired source. Do not read the summary array as the full source set.
- `available-cost.ts` is a presentation layer for report screens and the export. It is not recognized cost and not a close balance. It is imported directly, not re-exported from `index.ts`.

## Related context

- Shared dependencies: `src/lib/money`, `src/lib/logged-hours`, `src/lib/logged-hours-source`, `src/lib/payroll-run-roster`, `src/lib/salary-ctc`, `src/utils/payroll-calculation`, `src/utils/payroll-calculator`, and `src/utils/database`.
- [Company expenditure ADRs](../../../../../docs/adr/) — 0016 through 0021, then 0024 through 0026.
- [Coding standards](../../../../../CODING_STANDARDS.md) — data, security, and verification requirements.
- [Domain glossary](../../../../../GLOSSARY.md) — business vocabulary used here.
- [Monthly report screen and Excel export](../../../../../src/app/reports/company-monthly-cost/expenditure/company-reconciliation.tsx) — cross-folder consumers of the published reads.
- [Financial API routes](../../../../../src/app/api/admin/expenditure-close/route.ts) — close, revisions, commands, and source registers.
- Existing proof lives beside the pure rules: `available-cost.test.ts`, `ranking.test.ts`, and the two payroll oracle tests. Other write paths have route-level tests outside this folder.
