# src/app/api/reports/company-monthly-cost/

**Scope:** the Company Monthly Cost report API and its payroll-allocation commands.

The report leads with the company expenditure reconciliation, then exposes employee-cost views and the two versioned payroll-allocation commands. The accounting rules live in [`src/lib/company-expenditure/`](../../../../../../../src/lib/company-expenditure/) and the accepted decisions; these routes validate, authorize, and delegate.

## Entry points

| Route                                                                                                                                              | Use                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/route.ts)                                                               | `GET` meta, expenditure, monthly, FY, or legacy per-employee view. |
| [`expenses/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/expenses/route.ts)                                             | Direct-cost drilldown behind a month's figures.                    |
| [`payroll/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/payroll/route.ts)                                               | Employee-cost drilldown for one month.                             |
| [`payroll/revisions/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/payroll/revisions/route.ts)                           | Read allocation history; append one corrected version.             |
| [`payroll/reconstruction/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/payroll/reconstruction/route.ts)                 | Propose a historical reconstruction.                               |
| [`payroll/reconstruction/[uid]/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/payroll/reconstruction/%5Buid%5D/route.ts) | Approve or reject one reconstruction proposal.                     |
| [`download/route.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/download/route.ts)                                             | Excel for the same query shapes.                                   |
| [`financial-read-gate.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/financial-read-gate.ts)                                   | Shared three-source read conjunction.                              |

## Query contract

- No recognized params returns meta: months, financial years, current FY, employees, and expenditure months. Expenditure months are included only when the caller holds both source reads.
- `?view=expenditure&month=YYYY-MM` returns the reconciliation, close payload, revision payload, own client orders, and order totals. Optional `project_id` narrows the reconciliation. Optional `as_of=YYYY-MM-DD` must fall inside the month. Optional `reporting_currency` must be a three-letter code.
- `?view=monthly&month=YYYY-MM` returns the monthly employee-cost estimate.
- `?view=fy&fy=YYYY` returns the April–March FY matrix. `annual` and `financial_year` are accepted aliases; `fy_year` is an alias for `fy`.
- `?employee_id=&fy=YYYY` is the legacy per-employee view and wins over the view param when present.
- A bare `month` selects the monthly view. The route's branch order is: expenditure, meta, legacy employee, monthly, FY, meta fallback.
- Download accepts the same shapes. `view=expenditure` needs a month; a bare month selects monthly; `employee_id` selects the legacy workbook; otherwise the FY workbook is the default.

## Access gates

| Surface                         | Required grants                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| All JSON views and the root     | `reports:read`, or super admin.                                                      |
| Expenditure view and its export | `reports:read` **and** `other_expenses:read` **and** `payroll:read`, or super admin. |
| Expense drilldown               | `reports:read` **and** `other_expenses:read`, or super admin.                        |
| Payroll drilldown               | `reports:read` **and** `other_expenses:read` **and** `payroll:read`, or super admin. |
| Allocation revision read        | The same three reads.                                                                |
| Allocation revision write       | The three reads **and** `payroll:update`.                                            |
| Reconstruction propose          | `other_expenses:update` and the three reads.                                         |
| Reconstruction review           | `other_expenses:approve` and the three reads.                                        |

`canReadFinancialSources` owns the three-read conjunction for the reconstruction routes and the expenditure download. The payroll revision route defines an equivalent local helper, so the two copies must stay aligned. The expense drilldown intentionally stops at `other_expenses:read`; the payroll-bearing views add `payroll:read`. [`financial-read-gate.ts`](../../../../../../../src/app/api/reports/company-monthly-cost/financial-read-gate.ts) is a helper module, not a route; it exports only the predicate and has no HTTP method to authorize.

## Delegation

- `fetchCompanyReconciliation`, `loadCloseSnapshot`, `reviewReconciliation`, `loadRevisionHistory`, `loadRevisionCandidates`, `buildClosePayload`, `buildRevisionPayload`, and `fetchOrders` come from `src/lib/company-expenditure`.
- `fetchCostDrilldown`, `fetchPayrollDrilldown`, `fetchAllocationRevisionHistory`, `reviseEmployeeAllocation`, `proposeAllocationReconstruction`, and `reviewAllocationReconstruction` also come from that library. `CostError` keeps its status, code, and detail in the JSON response.
- Monthly, FY, and legacy reads delegate to [`employee-cost-data-source.ts`](../../../../../../../src/app/reports/company-monthly-cost/employee-cost-data-source.ts).
- The expenditure view opens a second connection for the close snapshot and revision history, then releases it in `finally`. The main reconciliation uses the library's own reads.
- The close and revision sections ride on the expenditure response to save a per-mount request. They are built from the reconciliation already computed plus month-bounded snapshot reads.

## Command semantics

- A financial month close freezes the reviewed figures. A later correction is a revision, never a silent edit. See [ADR-0024](../../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md) and [ADR-0025](../../../../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md).
- `POST payroll/revisions` requires `payroll_slip_id`, `expected_version`, and `lines`. A missing `lines` is 422; `[]` explicitly states "no eligible hours". Each line is `{ project_id, hours }`, and the command re-runs the canonical allocation rule with the recorded employer cost.
- `POST payroll/reconstruction` proposes a one-time allocation for a finalized slip with no saved shares. Nothing becomes recorded cost until approval.
- `POST payroll/reconstruction/[uid]` requires `command` (`approve` or `reject`) and `expected_version`. Approval freezes the reviewed figures; rejection changes nothing else. Neither touches the Payroll Slip, payment status, or Payroll Run.
- Both commands await `logActivity` rather than firing and forgetting. An audit-log failure after a successful command becomes a 500 response even though the command committed.

## Traps

- The root route checks `reports:read` before it branches. A caller without it gets 403 even for meta; a caller with it but without source reads gets meta with an empty `expenditure_months`.
- `as_of` is validated only when supplied. It must be a real date and share the month prefix; otherwise the response is 400 with `invalid_as_of` or `as_of_outside_month`.
- A supplied `reporting_currency` is uppercased and validated before any query. Absent means the company reporting currency.
- `month` is checked with a `YYYY-MM` regex. Some branches also check the month number. Do not assume every branch rejects `2026-00`.
- The reconstruction POST reads JSON without a local parse guard. Malformed JSON reaches the catch and returns 500, not 400.
- A revision POST with `employee_id`-style stray fields ignores them; only the documented body fields are read.
- The download's expenditure branch calls `fetchOrders` without a limit, while the JSON route passes `limit: 200`. Treat the workbook and JSON as separate projections.
- Excel responses set `Cache-Control: no-store`; the JSON expenditure response carries the close and revision truth, so do not cache it client-side either.
- The operator guide is the readable source for confirmed cost, salary estimate, partial totals, and paid-payroll coverage. The code does not restate those business definitions.

## Related context

- [Company Monthly Cost operator guide](../../../../../../../docs/app/reports/company-monthly-cost-guide.md) owns the plain-language accounting explanation.
- [ADR-0016](../../../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md), [ADR-0017](../../../../../../../docs/adr/0017-project-incurred-cost-and-commitments-are-separate.md), [ADR-0018](../../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md), and [ADR-0026](../../../../../../../docs/adr/0026-version-matched-expenditure-excel-export.md) own the cost, command, and export contracts.
- [Project expenditure design](../../../../../../../docs/app/reports/project-expenditure-design.md) and [implementation](../../../../../../../docs/app/reports/project-expenditure-accounting.md) place the reconciliation in the wider accounting model.
- [Company expenditure implementation](../../../../../../../docs/app/reports/company-expenditure-implementation.md) records the current build.
- [Company expenditure library](../../../../../../../src/lib/company-expenditure/) holds the projections and commands.
- [Reports API map](../README.md) and [API map](../../README.md) place this area.
