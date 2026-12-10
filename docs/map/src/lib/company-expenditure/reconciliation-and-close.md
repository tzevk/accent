# src/lib/company-expenditure/reconciliation-and-close

**Scope:** the monthly company reconciliation, comparable-period analysis, ranking, budget comparison, financial close, and closed-month revision workflow.

[`index.ts`](../../../../../src/lib/company-expenditure/index.ts) reads every wired source and calls the pure builders here.
Routes publish the result; the Excel export consumes the same interface.
Canonical decisions: [ADR-0019](../../../../../docs/adr/0019-approved-cost-budgets.md), [ADR-0024](../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md), [ADR-0025](../../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md), [ADR-0026](../../../../../docs/adr/0026-version-matched-expenditure-excel-export.md).

## Files

| File                                                                                                                                                                                                                                                                  | Responsibility                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`reconciliation.ts`](../../../../../src/lib/company-expenditure/reconciliation.ts)                                                                                                                                                                                   | Pure monthly payload: company slices, Project rows, evidence, notices, non-operating section, budgets |
| [`ranking.ts`](../../../../../src/lib/company-expenditure/ranking.ts)                                                                                                                                                                                                 | Comparable window, Project evidence, change states, ranking                                           |
| [`drilldown.ts`](../../../../../src/lib/company-expenditure/drilldown.ts)                                                                                                                                                                                             | One merged, filtered, sorted, paged ledger across sources                                             |
| [`available-cost.ts`](../../../../../src/lib/company-expenditure/available-cost.ts)                                                                                                                                                                                   | Presentation totals that add payroll estimates to confirmed cost                                      |
| [`budget-records.ts`](../../../../../src/lib/company-expenditure/budget-records.ts), [`budget-commands.ts`](../../../../../src/lib/company-expenditure/budget-commands.ts), [`budget-comparison.ts`](../../../../../src/lib/company-expenditure/budget-comparison.ts) | Budget reads, versioned lifecycle, isolated comparison                                                |
| [`close.ts`](../../../../../src/lib/company-expenditure/close.ts)                                                                                                                                                                                                     | Close review, frozen snapshot, closed-month guard, allocation guard registration                      |
| [`revisions.ts`](../../../../../src/lib/company-expenditure/revisions.ts)                                                                                                                                                                                             | Authorized correction of a closed cost or settlement                                                  |
| [`ranking.test.ts`](../../../../../src/lib/company-expenditure/ranking.test.ts), [`available-cost.test.ts`](../../../../../src/lib/company-expenditure/available-cost.test.ts)                                                                                        | Pure oracles for ranking and presentation totals                                                      |

## The monthly reconciliation

`buildReconciliation` is pure. `fetchCompanyReconciliation` loads all sources and passes them in.

- Only operating records carry cost. Non-operating balances and unresolved nature are stated apart.
- A confirmed amount is `recognized_amount`; if that is null, the evaluation's amount. A missing amount makes a subtotal null, not zero.
- Approved period charges count in their own month, in the source's destination and currency.
- Recorded employee cost joins the payroll-currency slice: Project shares to Incurred Project Cost, unallocated shares to Unallocated Cost.
- A month is `complete` when at least one currency exists, every confirmed record and counted charge is supported in the requested reporting basis, and recorded payroll matches that basis.
- `complete` publishes a reporting-currency total. One known currency that cannot convert keeps its own total. Anything else publishes no combined total.
- Currencies are never added. Per-currency totals carry their own reporting slice.

A Project filter narrows only `projects`, `filtered_subtotal`, and the visible budget rows.
Company figures, ranking, comparison, and notices stay company-wide.

## Comparison and evidence

`comparisonWindow` measures an unfinished month over the first N days of both months, clamping the prior window to its length.
A fully elapsed month compares whole months.

A record is inside a partial window only when its service period has both endpoints in that month and the end is within the elapsed days.
A cross-cutoff period, a period without a start, and a bill-date-only period are `unproven`.
Unproven records, day-less period charges, and recorded payroll withhold the change instead of guessing.

`projectEvidence` classifies a row as `incomplete`, `reconstructed`, `estimated`, or `recorded`, with every finding named.
`rankProjects` orders by available cost, including estimates, and by confirmed change. Positions are per currency; ties share a position. An unknown prior amount makes the row unranked by increase.
[`ranking.test.ts`](../../../../../src/lib/company-expenditure/ranking.test.ts) pins the tie behavior.

`available-cost.ts` adds estimates only for display. The tests pin two rules: recorded cost replaces an estimate rather than adding to it, and an unsupported estimate currency makes the combined figure null.

## Drilldown

`loadCombinedDrilldown` merges direct, supplier, other-expense, petty-cash, and accrual records, then sorts and pages once.
A page therefore cannot skip another source's rows.
Confirmed operating cost, non-operating amount, and unresolved nature are separate totals.
Period charges appear separately; only approved charges whose source is still recognized count.

## Budgets

A budget is its own record and journal.
Only an `approved` budget with scope `project_incurred_cost`, the same Project, same currency, and a period exactly equal to the selected month can publish a variance.
No proportional allocation and no currency conversion exist.
The month's cost must be supported by a confirmed item, an approved period charge, or a recorded employee allocation. Otherwise the outcome is `unsupported_incurred_cost`.
Several matching approved budgets produce `ambiguous`; none is chosen.
Budget-only rows state a budget with no recorded cost.
The budget section never enters company cost, Project cost, or evidence.
Approval locks the Project row first, then the budget, then supersedes overlapping approved budgets of the same Project, currency, and scope.

## Close

`executeCloseCommand` accepts a fully elapsed `YYYY-MM` only. The current month cannot close.
It checks `expectedVersion` (`0` while open), reads `fetchCompanyReconciliation` on the same transaction connection, reviews it, and inserts one `financial_close_snapshots` row.
A repeated close with the read-back version returns the existing row.
A competing insert loses on the unique month key and reports `stale_version`.

`reviewReconciliation` blocks on:

- a declared source that is not wired;
- coverage notices for no recognized cost, open or unclassified records, missing amount, missing currency or conversion evidence, unresolved tax or tax evidence, unresolved nature, unapproved non-operating items, orphaned charges, unresolved petty-cash spending or settlements, and unresolved cash targets;
- supplier commitment exceptions attributable to the closing month.

Payroll gaps, partial cash cover, and other notices are warnings. Finalizing payroll never closes the month.

`isMonthClosed`, `closeRefusalForMonth`, and `assertMonthOpen` are the guard seam.
Every ordinary write path calls the guard before its state check, row update, and journal append.
`assertMonthOpenOrRevision` lets a validated revision through only for its own closed month and matching close UID.

## Revisions

A revision is a versioned command, not an edit.
It requires a target, `expectedVersion`, `targetCloseVersion`, reason, and evidence.
It refuses an open month, a stale target, a moved close, and payroll targets.
It refuses a partly replaced accrual and a split-invoice slice restatement.
A correction runs the source's ordinary command, then carries linked order consumptions: release and re-record on amount or period change, release on cancel.
One `financial_revision_events` row stores prior and new figures with Project and source labels. Live masters supply labels when available; the frozen snapshot fills renamed or deleted ones.
A repeated `revisionUid` returns the existing result.
The frozen snapshot never changes.

## Traps

- `loadCloseSnapshot` accepts JSON as a string, Buffer, or parsed object. Keep that tolerance.
- A revision into another closed month is refused. Correct that month through its own revision.
- A correction must leave a recognized cost recognizable; otherwise it would read as confirmed while carrying no valid amount.
- An ordinary write to a closed month must fail before any journal append. The guard order matters.
- The export is not a second calculation. It reads the published reconciliation and the presentation helpers.

## Proof and consumers

The pure ranking and presentation tests live here.
Close and revision behavior is exercised through the payroll close oracle and the routes under `src/app/api/admin/expenditure-close/` and `src/app/api/admin/expenditure-revisions/`.
The report route and screen live under `src/app/reports/company-monthly-cost/`; the Excel export is [`expenditure.ts`](../../../../../src/app/reports/company-monthly-cost/excel/expenditure.ts).
