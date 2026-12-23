# src/app/reports

**Scope:** the report pages under `src/app/reports`. The JSON, download, and command endpoints live under [src/app/api/reports](../../../../../src/app/api/reports/); canonical financial interpretation lives in [src/lib/company-expenditure](../../../../../src/lib/company-expenditure/index.ts).

## Purpose

Each folder is one report or one report family. Most pair a client `page.tsx` with a server `data-source.ts`, an optional Excel/PDF builder, and tests. Read the family guide before changing a report: several reports deliberately answer different questions and must not share totals.

## Entry point that is not an index

[page.jsx](../../../../../src/app/reports/page.jsx) is the page at `/reports`, but it renders **Salary Reports**: payroll slip generation, listing, editing, deletion, Excel export, bulk PDF, and an A5 print slip. It calls `/api/payroll/*`, not the report endpoints. The safe-print path builds a constant HTML skeleton and fills `[data-field]` nodes with `textContent`, so slip values are never parsed as markup.

The report families are reached by their own URLs (`/reports/attendance-report`, `/reports/company-monthly-cost`, and so on), not from a list in this page.

## Report families

| Family                | Guide                                                            | Current role                                                                                                      |
| --------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Attendance            | [attendance-report/README.md](attendance-report/README.md)       | Month matrix of Employee Logged Hours and First/Last Punch; External Team Member hours excluded                   |
| Client balance        | [client-balance/README.md](client-balance/README.md)             | Client-level invoiced/received/issued balance plus drill-down                                                     |
| Company cost          | [company-monthly-cost/README.md](company-monthly-cost/README.md) | Employee cost, company expenditure, budgets, close, exports                                                       |
| Employee report       | [employee-report/README.md](employee-report/README.md)           | One card per roster employee with daily activity rows                                                             |
| Employee utilization  | [employee-utilization/README.md](employee-utilization/README.md) | Utilization formula, roster, breakdown, Excel; External Team Member hours excluded                                |
| Lead audit            | [lead-audit/README.md](lead-audit/README.md)                     | Paginated lead outcomes with verified conversion evidence                                                         |
| Leave overlaps        | [leave-overlaps/README.md](leave-overlaps/README.md)             | Client-computed overlapping leave report                                                                          |
| Manhours billing      | [manhours-billing/README.md](manhours-billing/README.md)         | Monthly client statement and Apr–Mar billing/P&L matrix; External Team Member assignment hours excluded           |
| Project activities    | [project-activities/README.md](project-activities/README.md)     | Project activity tree and Excel export; includes External Team Member effort                                      |
| Project status        | [project-status/README.md](project-status/README.md)             | Person × day hours and completed quantity for one project; includes External Team Member effort                   |
| Project-wise manhours | [project-manhours/README.md](project-manhours/README.md)         | April–March Logged Hours matrix across Projects with search, zero-hour toggle, sorting, sticky context and totals |
| Sales register        | [sales-register/README.md](sales-register/README.md)             | Invoice outstanding balances, tax split, receipts, overdue days                                                   |
| Timesheet report      | [timesheet-report/README.md](timesheet-report/README.md)         | Employee attendance-backed timesheets or External Team Member project-hours timesheets                            |

## Shared boundaries

- **Server data sources** import `@/utils/database` and must never be imported by client components except as types. Client pages call the matching `/api/reports/*` route.
- **Permissions differ by family.** Attendance and client balance accept report read, their field permission, or super-admin. Company cost deliberately rejects Project Activity alone and requires the financial read sources. Check the family guide before reusing a gate.
- **Exports are server-built.** ExcelJS and PDF builders run in route handlers; pages request a blob rather than constructing workbook data. Report Export text is not proof that a route exists.
- **Figures have different bases.** Logged Hours, payroll employer cost, recognized direct cost, invoiced value, and billed hours are separate measures. A family guide names its source; do not add measures across families.
- **Worker attribution is one rule.** [src/lib/logged-hours-source.ts](../../../../../src/lib/logged-hours-source.ts) distinguishes Employee hours from External Team Member hours (ADR-0042). Project-effort readers (Project Activities, Project Status, Project-wise Manhours, project activity work logs and totals) include External Team Member hours. Employee-only readers (Attendance, Employee Utilization, Payroll, Manhours Billing assignment hours, Company Monthly Cost/Project cost) exclude them. The Timesheet Report uses explicit Employee or External subject selectors instead of attribution matching.
- **Tests are local proof, not a suite result.** Each guide points at the tests that pin its non-obvious rules.

## Related context

- Canonical rules: [AGENTS.md](../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../GLOSSARY.md), [docs/adr](../../../../../docs/adr).
- API map: [src/app/api/README.md](../api/README.md) (owned by the API slice).
