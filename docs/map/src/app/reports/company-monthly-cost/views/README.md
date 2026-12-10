# src/app/reports/company-monthly-cost/views

**Scope:** the client-side presentation modules for the Company Monthly Cost report: the monthly tables, financial-year matrix, printable project-wise sheet, salary disclosure banner, pure label and picker helpers, and their tests. The page that owns selection, fetching, and row filtering lives in [page.tsx](../../../../../../../src/app/reports/company-monthly-cost/page.tsx).

## Purpose

Show employee cost for one month or one financial year from an already-computed payload. The views format and disclose figures. They do not fetch, reprice, or infer cost.

## Entry points

- [monthly-view.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/monthly-view.tsx) exports `MonthlyView`. It renders the detailed printable sheet, the by-employee table, or the by-project table for the selected month.
- [fy-view.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/fy-view.tsx) exports `FyView`. It renders the same three breakdowns as a month-column matrix for a financial year, in hours or cost metric.
- [salary-disclosure.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/salary-disclosure.tsx) exports `SalaryDisclosure`. The page mounts it once above the monthly report.
- [helpers.ts](../../../../../../../src/app/reports/company-monthly-cost/views/helpers.ts) exports month labels, project identity, and the Company Expenditure month picker.
- [project-wise-monthly-report.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/project-wise-monthly-report.tsx) is the printable sheet opened by `MonthlyView` in detailed mode.
- All modules use named exports; there is no default export.

## Boundaries and decisions

| Area                 | Contract                                                                                                                                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload only         | `MonthlyView` and `FyView` receive `data`, `totals`, filtered row lists, and breakdown or metric choices as props. They render stored amounts, `cost_known` flags, and counts.                                                                                                                                         |
| Unknown vs zero      | A false `cost_known` never prints as a plain zero. Monthly rows show `—`; FY cells show `—` only when the unknown amount is zero, otherwise a starred partial. A known zero renders as `₹0.00`. FY cells treat a missing `monthly_cost_known[key]` as known (`!== false`), so the payload must supply every month key. |
| Partial month        | `MonthlyView` derives `partial` with `monthlyTotalIsPartial(data.payroll, data.salary)` and passes it to footers and the printable sheet. Its test pins a partial total when the salary population is incomplete even though payroll `unpriced_count` is zero.                                                         |
| Project salary notes | Row and project wording comes from the sibling [salary-display module](../../../../../../../src/app/reports/company-monthly-cost/salary-display/salary-display.ts). `costRowDisclosure` supplies `unavailableReason ?? basisNote`; `projectSalaryNotes` receives availability counts plus a legacy count.              |
| Legacy count         | Project availability counts carry no legacy-basis field. `MonthlyView` walks `sections[].rows`, collects distinct employee ids with `salary.legacy_fallback`, and keys them by `projectKey`.                                                                                                                           |
| FY months            | Headers use `data.months`; cells and totals use `data.month_keys`. The arrays must stay parallel and in the same order.                                                                                                                                                                                                |
| Coverage notices     | `SalaryDisclosure` displays only notices whose code exists in `SALARY_COVERAGE_CODES`. Other page-level coverage notices stay with the page.                                                                                                                                                                           |

## Monthly view

- Null `data` shows "Select a month to view company cost."
- `byEmployee` shows Sr, Employee, Department, Designation, Rate/Hr, Hours, Cost, and Projects. Each cost cell carries the row disclosure note. The footer repeats the partial or full-period label.
- `byProject` links each project to `/projects/{id}` when an id exists. It shows unpriced counts and appends salary notes from availability counts and the derived legacy count.
- `detailed` delegates to `ProjectWiseMonthlyReport` with `partial` and `data.totals.total_cost`.
- The legacy map is computed before the breakdown branch; only the by-project branch reads it.

## FY view

- Null `data` shows "Select a financial year to view the company cost matrix."
- `fyCell` and `fyTotalCell` keep hours visible. Cost becomes a value, a starred partial (`₹250.00 *`), or `—` when the unknown amount is zero. `fyRowCost` and `fyTotalCost` apply the same rule to subtotals.
- Rows with unknown cost add "Worked in month — not included in finalized payroll" when `worked_outside_finalized_run` is true. Otherwise they add "Cost unavailable for this month — unknown, not zero". `employment_issue` adds an employment-dates warning.
- `fyTotalLabel` names the metric and adds "partial, unknown cost excluded" for an unknown cost total.
- Every FY footer's final cell reads `data.summary.employee_count`; the by-employee table labels that column Projects. The detailed footer has one more cell than its header columns.

## Printable project-wise sheet

- One bordered section per project: project identity, name, client, and `compactMonthLabel(month)`.
- Rows renumber from `rowIndex + 1` rather than `row.sr_no`. Each row shows hourly cost, hours, a formatted amount, and a disclosure note.
- Each section footer can show an unpriced count and salary notes. The final green row shows the overall total or the partial label. Captions are `sr-only`.
- Empty sections show "No logged manhours" and state that hours come from daily activity logs.

## Salary disclosure

- One section states the month's gap causes and counts, coverage notices, legacy gross basis, recorded and not-consulted populations, and a details list of affected employees.
- It returns null when no gap, legacy, recorded, not-consulted, or recognized coverage notice exists.
- A compact paragraph appears when only population notes apply. The amber `role="status"` section appears for gaps, legacy, or notices. Both branches spell out the recorded and not-consulted sentences separately.

## Pure helpers

- `monthLabel` returns "September 2026"; `compactMonthLabel` returns "Sep-26". Both return the input unchanged when it is not a valid `YYYY-MM` month.
- `projectKey` prefers id, then code, then name, then "unknown". `projectLabel` joins code and name, or returns "Unknown project".
- `expenditureMonths` starts from explicit source months, adds the current and selected months, then generates April–March months for the current and selected financial years, capped at the current month. Sorting is newest first. Explicit months survive even when future or non-calendar; no future month is generated.

## Tests

- [helpers.test.ts](../../../../../../../src/app/reports/company-monthly-cost/views/helpers.test.ts) uses literal expected month lists for FY rollover, first-month April, historical selection, dedupe, no future generation, preserved future inputs, and missing or invalid current month.
- [monthly-view.test.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/monthly-view.test.tsx) drives four salary evidence modes through the employee and project tables and the detailed sheet. It checks distinct labels, derived legacy counts, and the partial footer.
- [fy-view.test.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/fy-view.test.tsx) covers known zero, unknown zero, and unknown partial cost in the detailed cost matrix. It asserts `₹0.00`, `—`, `₹250.00 *`, and the partial total label. Hours and the other two FY breakdowns have no direct test here.
- `SalaryDisclosure` has no direct test in this folder. `ProjectWiseMonthlyReport` is covered through the monthly detailed test.

## Workarounds and traps

- [helpers.ts](../../../../../../../src/app/reports/company-monthly-cost/views/helpers.ts) imports `financialYearOf` from `@/lib/company-expenditure/ranking`, not the server barrel. Its comment records why: the barrel opens the database pool, which must not enter client code.
- A missing FY `monthly_cost_known` entry reads as known, not unknown. Populate the map for every displayed month.
- `expenditureMonths` assumes zero-padded `YYYY-MM` strings for ordering; it does not validate source months.
- `projectKey` can collide when several projects lack an id and share a code or name. Keep it scoped to one render.
- The two disclosure branches duplicate the recorded and not-consulted copy, so update both.
- `ProjectWiseMonthlyReport` receives the raw `month` for its compact label and a separate `monthLabel` for captions; do not swap them.

## Files

| File                                                                                                                               | Role                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [fy-view.test.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/fy-view.test.tsx)                               | Known-zero and unknown-cost FY matrix assertions         |
| [fy-view.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/fy-view.tsx)                                         | Financial-year matrix, metric switch, unknown-cost cells |
| [helpers.test.ts](../../../../../../../src/app/reports/company-monthly-cost/views/helpers.test.ts)                                 | Literal month-picker expectations                        |
| [helpers.ts](../../../../../../../src/app/reports/company-monthly-cost/views/helpers.ts)                                           | Month labels, project keys, Financial Year picker months |
| [monthly-view.test.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/monthly-view.test.tsx)                     | Salary disclosure across monthly breakdowns              |
| [monthly-view.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/monthly-view.tsx)                               | Monthly breakdown switch and footers                     |
| [project-wise-monthly-report.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/project-wise-monthly-report.tsx) | Printable per-project cost sheet                         |
| [salary-disclosure.tsx](../../../../../../../src/app/reports/company-monthly-cost/views/salary-disclosure.tsx)                     | Monthly salary evidence banner                           |

## Related context

- Parent [company-monthly-cost guide](../README.md), [reports map](../../README.md), and [repository map](../../../../../README.md).
- [page.tsx](../../../../../../../src/app/reports/company-monthly-cost/page.tsx), [types.ts](../../../../../../../src/app/reports/company-monthly-cost/types.ts), [salary-display.ts](../../../../../../../src/app/reports/company-monthly-cost/salary-display/salary-display.ts), [format.js](../../../../../../../src/lib/format.js), and [ranking.ts](../../../../../../../src/lib/company-expenditure/ranking.ts).
- Canonical terms and decisions: [GLOSSARY.md](../../../../../../../GLOSSARY.md), [ADR-0001](../../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md), [ADR-0016](../../../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md), and the [architecture map rules](../../../../../../../CODING_STANDARDS.md#architecture-map).
