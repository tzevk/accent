# docs/app/reports/

**Scope:** financial reporting, employee-cost reports, client balance, timesheet and billing reports, and the Lead outcomes report.

This folder mixes current implementation contracts, end-user help, approved designs, and research notes. Read the status line first; several interface documents have been superseded without deleting the older detail.

## Company expenditure and financial close

| Document                                                                                                    | Status and use                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Company expenditure implementation](../../../../../docs/app/reports/company-expenditure-implementation.md) | Current implementation contract for tickets #306–#324 and #382. Recognition, budgets, payroll allocation, close, revisions, cash, currency, petty cash, accruals, orders, and the Excel export. |
| [Company Monthly Cost guide](../../../../../docs/app/reports/company-monthly-cost-guide.md)                 | End-user reading guide for `/reports/company-monthly-cost`: labels, partial totals, estimates, budgets, close, and the help popover.                                                            |
| [Project expenditure design](../../../../../docs/app/reports/project-expenditure-design.md)                 | Accepted cost model, approved 2026-10-06. Confirmation covered the model, not implementation authorization.                                                                                     |
| [Project expenditure specification](../../../../../docs/app/reports/project-expenditure-spec.md)            | Implementation requirements and 23 end-to-end scenarios. Its Playwright seam note is dated: the harness was removed on 2026-10-10, but the current repository again has `e2e/` specs.           |
| [Project expenditure accounting](../../../../../docs/app/reports/project-expenditure-accounting.md)         | Research note on accrual recognition, recoverable tax, assets, commitments, and management practice. Not an accounting policy.                                                                  |
| [Monthly expense business decisions](../../../../../docs/app/reports/monthly-expense-business-decisions.md) | Research note with ten ranked improvements. These are proposals; verify each against current code before describing it as shipped.                                                              |
| [Order direction and identity](../../../../../docs/app/reports/order-direction-and-identity.md)             | Current `orders` contract, legacy review, supplier commitment consumption, and accrual consumption.                                                                                             |

## Employee-cost and billing reports

| Document                                                                                              | Current note                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Timesheet implementation](../../../../../docs/app/reports/timesheet-implementation.md)               | Reads effective daily attribution: legacy `daily_entries` plus Work Period slices. Work Periods are live in source.                                             |
| [Manhours billing implementation](../../../../../docs/app/reports/manhours-billing-implementation.md) | Monthly and annual billing views. Manhours tab wins; daily entries are the fallback. Rates use the unrounded value for billing and a rounded value for display. |
| [Client balance implementation](../../../../../docs/app/reports/client-balance-implementation.md)     | Five-source AR report with master-name normalization and a per-client drill-down. Navigation is TEMP-HIDDEN; the route still works.                             |

## Lead outcomes and audit history

The current interface is one **Lead outcomes** list at `/reports/lead-audit`, implemented in #472.

| Document                                                                                  | Status                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Lead outcomes specification](../../../../../docs/app/reports/lead-audit-spec.md)         | Current interface contract. Project > Proposal > Lead outcome precedence, six outcome values, 25 rows per page, and the `20261130144318_proposal_rejection_reason` rollout. Supersedes the multi-view interface. |
| [Lead audit design](../../../../../docs/app/reports/lead-audit-design.md)                 | Historical approved design for the superseded five-view dashboard.                                                                                                                                               |
| [Lead audit implementation](../../../../../docs/app/reports/lead-audit-implementation.md) | Historical implementation record for that dashboard. Server operations remain relevant for existing callers.                                                                                                     |
| [Work and accountability](../../../../../docs/app/reports/lead-audit-work.md)             | Work population, authorship, contact definitions, evidence, and coverage.                                                                                                                                        |
| [Current state](../../../../../docs/app/reports/lead-audit-current-state.md)              | Five queue definitions, current-owner workload, and counter-versus-evidence units.                                                                                                                               |
| [Cohort and conversion](../../../../../docs/app/reports/lead-audit-conversion.md)         | Cohort rate, dated handoffs, canonical Proposal resolution, and independent Proposal/Project grants.                                                                                                             |
| [Time to first outreach](../../../../../docs/app/reports/lead-audit-timing.md)            | Median, nearest-rank p90, and the exclusion precedence for missing, negative, and incomplete intervals.                                                                                                          |
| [Audit and coverage](../../../../../docs/app/reports/lead-audit-audit-and-coverage.md)    | Recording-time evidence, correction narrative, deleted evidence, and coverage exclusions.                                                                                                                        |
| [Print summary](../../../../../docs/app/reports/lead-audit-print.md)                      | Browser-print document. Needs the two read grants, not `reports:export`.                                                                                                                                         |
| [Excel export](../../../../../docs/app/reports/lead-audit-export.md)                      | Complete workbook behind `reports:export`; narrative is opt-in and formula-like text stays text.                                                                                                                 |

## Shared boundaries and invariants

- `src/lib/company-expenditure/index.ts` is the public financial interface. Screens, routes, drilldowns, and exports read it rather than reimplementing period, tax, currency, or allocation rules.
- `recognition_state = 'recognized'` is confirmed cost. Register status, order date, invoice date, and payment date do not establish it.
- A missing amount is NULL, never zero. Known zero, unpriced placeholder, estimate, and unknown stay distinct.
- Currencies are never added without stored conversion evidence. A multi-currency company total is unavailable; per-currency subtotals carry the figures.
- Financial writes are versioned commands with one append-only journal row. A repeated request changes nothing; a stale version writes nothing.
- Financial close freezes a snapshot. Ordinary writes to a closed month return `409 month_closed`; corrections use explicit revisions.
- Payroll finalization freezes employee-cost attribution. It does not close supplier cost or the financial month.
- Report reads require `reports:read` plus the relevant source grants. The expenditure reconciliation also requires `other_expenses:read` and `payroll:read`. Project Activity access alone does not open it.

## Workarounds and traps

- Migration names in these documents use the historical `migrations/*.js` paths. Active migrations now live in `drizzle/history/` or `drizzle/<timestamp>_<name>/`; use [local database operations](../../../../../docs/agents/local-database.md) for the current apply route.
- Statements that the Playwright harness was removed are true for 2026-10-10, not for the current tree. `e2e/` exists and owns the maintained browser coverage.
- The Lead audit implementation and design describe five views, tabs, print, and export. The current page is Lead outcomes; those sections survive as server contracts and historical rationale.
- The 2026-10 monthly-expense note records that monthly/FY workbooks omit confidence columns the JSON computes. Check the current builders before treating that as an open gap.
- The Manhours Billing display rate is rounded; billing uses the unrounded rate. Comparing the two produces an apparent cent mismatch by design.
- Client Balance is reachable by URL but absent from navigation. Do not treat the hidden entry as removed code.
- `docs/explanations/notes.md` is ignored scratch. The monthly-expense note cites it as a request trace only, never as behavior proof.

## Related context

- [ADR index](../../adr/README.md) groups the financial, payroll, and Lead decisions.
- [Documentation index](../../../../../docs/README.md) states known implementation status.
- [Repository map](../../../README.md) locates report source and API handlers.
- [Verification map](../../../../../docs/agents/verification-map.md) links maintained proof for several report outcomes.
