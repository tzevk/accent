# src/app/reports/company-monthly-cost

**Scope:** the Company Monthly Cost report: live employee-cost views, the expenditure workspace entry point, server payloads, fixtures, and Excel exports. Routes live under [src/app/api/reports/company-monthly-cost](../../../../../../src/app/api/reports/company-monthly-cost/route.ts).

## Purpose

Answer two different questions behind one page. The employee-cost views show what the company spent on employees for a month or financial year. The expenditure view shows recognized company cost, budgets, commitments, cash, close state, and revisions. The two must not be added together into one invented total.

## Entry points

- [page.tsx](../../../../../../src/app/reports/company-monthly-cost/page.tsx) is the client page. It opens on Company Expenditure, with Employee Cost — Month and Employee Cost — FY as the other modes. `?sample=1` uses fixtures for the monthly and FY views only.
- [employee-cost-data-source.ts](../../../../../../src/app/reports/company-monthly-cost/employee-cost-data-source.ts) is server-only. It loads the shared payroll interpretation and builds the monthly and FY payloads.
- [excel/](../../../../../../docs/map/src/app/reports/company-monthly-cost/excel/README.md) builds the workbooks.
- [expenditure/README.md](expenditure/README.md) maps the expenditure workspace.
- [views/README.md](views/README.md) maps the monthly and FY tables.

## Boundaries and decisions

| Area             | Contract                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cost source      | Employee cost comes from `loadPayrollMonth` in `@/lib/company-expenditure`: frozen recorded employer-cost allocations where Payroll Finalize exists, and a payroll-based estimate elsewhere. The obsolete gross-first rate × hours path is gone. See [ADR-0016](../../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md). |
| Hours            | Logged Hours are parsed from `logged_activity_assignments.daily_entries`, including Work Period attribution. The payroll interpretation owns each Employee's Project shares; this report aggregates them.                                                                                                                                        |
| Unknown cost     | `cost_known: false` means unknown, not zero. A known zero stays a real `0` with `cost_status: 'known_zero'`. The Excel writers print `—` for unknown and append `*` to a partial amount.                                                                                                                                                         |
| Unallocated cost | Hours without a Project appear as `NO-PROJECT`; recorded cost with no Logged Hours appears as `NO-LOGGED-HOURS`. Neither is redistributed to known Projects.                                                                                                                                                                                     |
| Monthly rows     | One row per Employee and cost destination, plus employee and project aggregates. Recorded and estimated portions stay separate.                                                                                                                                                                                                                  |
| FY rows          | One row per Employee and destination across Apr–Mar, with per-month known flags. Empty months are zero, not undefined.                                                                                                                                                                                                                           |
| Money            | Decimal.js through `@/lib/money`, ROUND_HALF_UP. `rateOf` derives cost ÷ hours; `Math.round` would mis-round values such as 10.075.                                                                                                                                                                                                              |
| Access           | The page accepts super-admin or `reports:read`; Project Activity field permission is deliberately not accepted. Recording, recognizing, revising, settling, and closing need their own `other_expenses` / `payroll` privileges, mirrored by the server.                                                                                          |
| Exports          | [download route](../../../../../../src/app/api/reports/company-monthly-cost/download/route.ts) serves monthly, FY, expenditure, and legacy per-employee workbooks. `?sample=1` disables export.                                                                                                                                                  |

## Workarounds and traps

- [types.ts](../../../../../../src/app/reports/company-monthly-cost/types.ts) is the UI mirror of the payload, not the canonical server type. It is narrower than `employee-cost-data-source.ts`: fields such as `cost_status`, `recorded_cost`, and `estimated_cost` exist on the server row but not on this mirror. Do not treat the mirror as the full contract.
- The meta probe combines company and legacy employee metadata in the route. `fetchCompanyCostMeta` adds the current month even when no hours exist, so the Expenditure picker always has a live month.
- The page chooses the default month differently per mode: Expenditure opens the current month; employee views open the latest month with data.
- Search filters displayed rows only. Totals remain full-period, and the page says so in its no-match notice.
- The FY workbook header comment says "4 sheets"; `buildFYWorkbook` actually writes six: detailed hours, detailed cost, employee hours, employee cost, project hours, project cost. Trust the builder, not the comment.
- `legacy-fy.ts` is still reachable from the download route for the employee-specific Excel view. It is legacy, not dead code.
- [print-styles.ts](../../../../../../src/app/reports/company-monthly-cost/print-styles.ts) is a string of CSS Paged Media rules. It hides the navbar and sidebar and widens tables; print layout depends on the `.cmc-*` class names in the page.
- [employee-cost-mock-data.ts](../../../../../../src/app/reports/company-monthly-cost/employee-cost-mock-data.ts) is a fixture only. Nothing under `src/app/api` reads it. It mirrors payroll totals and salary evidence, and its test pins the mirror.

## Files

| File                                                                                                                                                                                                                   | Role                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [page.tsx](../../../../../../src/app/reports/company-monthly-cost/page.tsx) / [test](../../../../../../src/app/reports/company-monthly-cost/page.test.tsx)                                                             | Mode switch, filters, permissions, export/print, salary disclosure |
| [types.ts](../../../../../../src/app/reports/company-monthly-cost/types.ts)                                                                                                                                            | UI DTO mirror                                                      |
| [employee-cost-data-source.ts](../../../../../../src/app/reports/company-monthly-cost/employee-cost-data-source.ts) / [test](../../../../../../src/app/reports/company-monthly-cost/employee-cost-data-source.test.ts) | Server fetch and pure allocation/aggregate builders                |
| [employee-cost-mock-data.ts](../../../../../../src/app/reports/company-monthly-cost/employee-cost-mock-data.ts) / [test](../../../../../../src/app/reports/company-monthly-cost/employee-cost-mock-data.test.ts)       | September/August finalized and October open fixtures               |
| [salary-display/salary-display.ts](../../../../../../src/app/reports/company-monthly-cost/salary-display/salary-display.ts)                                                                                            | Salary-gap vocabulary and row disclosure                           |
| [print-styles.ts](../../../../../../src/app/reports/company-monthly-cost/print-styles.ts)                                                                                                                              | Print stylesheet                                                   |
| [excel/](excel/README.md)                                                                                                                                                                                              | Monthly, FY, expenditure, and legacy workbook builders             |
| [expenditure/](expenditure/README.md)                                                                                                                                                                                  | Financial workspace and command UI                                 |
| [views/](views/README.md)                                                                                                                                                                                              | Monthly and FY presentation                                        |

## Related context

- [Company Expenditure library](../../../../../../src/lib/company-expenditure/index.ts) owns interpretation, close, revisions, cash, and budgets.
- Canonical rules: [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md), [ADR-0016–0026](../../../../../../docs/adr/).
