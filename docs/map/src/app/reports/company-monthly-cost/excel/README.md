# src/app/reports/company-monthly-cost/excel

**Scope:** server-side ExcelJS workbook builders for the Company Monthly Cost report. The download route is [src/app/api/reports/company-monthly-cost/download/route.ts](../../../../../../../src/app/api/reports/company-monthly-cost/download/route.ts).

## Purpose

Turn an already-computed payload into an evidence workbook. No builder re-reads the database or invents a second financial interpretation. README comment or not, these modules are server-only because `exceljs` is in `next.config.ts` `serverExternalPackages`.

## Entry points

| Builder                                                                                                                     | Workbook                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [monthly.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/monthly.ts) `buildMonthlyWorkbook`             | Three sheets: Detailed, By Employee, By Project                                                        |
| [fy.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/fy.ts) `buildFYWorkbook`                            | Six sheets: detailed hours/cost, employee hours/cost, project hours/cost                               |
| [legacy-fy.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/legacy-fy.ts) `buildWorkbook`                | Legacy employee-specific Monthly Hours and Monthly Cost                                                |
| [expenditure.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/expenditure.ts) `buildExpenditureWorkbook` | Five audit sheets: reconciliation, project detail, budgets & commitments, cash paid, revisions & close |

Each builder also exports a `...Buffer` async function used by the route.

## Boundaries and decisions

- Amounts arrive precomputed. The monthly and FY builders only aggregate the rows they receive; the expenditure builder reads `CompanyReconciliation` and related payloads from `@/lib/company-expenditure`.
- Unknown cost is never printed as zero. Monthly/FY cells use `—` for unknown, and a partial known amount gets a trailing ` *`. The totals row states "partial: unknown cost excluded".
- Monthly workbooks append the salary population from `salaryWorkbookSummary` and per-row disclosure from `costRowDisclosure`. A known zero, legacy gross basis, frozen recorded cost, and an ambiguous salary all read differently.
- FY workbooks never show a month the payload marks unknown as a confirmed `0`; `monthly_cost_known` decides the `—`.
- The expenditure workbook follows [ADR-0026](../../../../../../../docs/adr/0026-version-matched-expenditure-excel-export.md). It states the close snapshot, version, revisions, and unmatched budget comparisons instead of manufacturing values.
- Budget variance is presentation only: approved budget minus confirmed cost, divided by a positive budget. It uses Decimal helpers and never recalculates cost.
- Client order values appear under a prominent warning. They are commercial context, not revenue, profit, or expenditure.
- Currency subtotals are stated per currency; no builder adds currencies together.

## Workarounds and traps

- [fy.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/fy.ts) still contains the comment "4 sheets" but writes six. The code is authoritative.
- `legacy-fy.ts` is not dead: the download route selects it for the legacy employee-specific FY export.
- [monthly.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/monthly.ts) labels Project rows with salary availability counts and derives the legacy-basis count from detail rows, because the project aggregate does not carry CTC source counts.
- [expenditure.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/expenditure.ts) merges cells and addresses columns by index. Adding a column without shifting the hard-coded cell indexes corrupts the sheet.
- `renderValue` writes `—` for null. A real zero remains a number. Keep that distinction when adding a row.
- [theme.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/theme.ts) holds shared tints, borders, fonts, and `sanitizeName`. Filenames are sanitised before use.
- [monthly.test.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/monthly.test.ts) and [fy.test.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/fy.test.ts) pin the unknown/known-zero wording and the partial total label.
- No builder has a test for every sheet. Absence of a test is not proof of correctness.

## Files

| File                                                                                               | Role                                            |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| [monthly.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/monthly.ts)           | Monthly company workbook with salary disclosure |
| [monthly.test.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/monthly.test.ts) | Monthly workbook disclosure cases               |
| [fy.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/fy.ts)                     | FY company workbook, six metric sheets          |
| [fy.test.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/fy.test.ts)           | FY unknown/known-zero and partial-total cases   |
| [legacy-fy.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/legacy-fy.ts)       | Legacy per-employee FY workbook                 |
| [expenditure.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/expenditure.ts)   | Five-sheet financial evidence workbook          |
| [theme.ts](../../../../../../../src/app/reports/company-monthly-cost/excel/theme.ts)               | Shared colours and cell helpers                 |

## Related context

- [Company Monthly Cost guide](../README.md)
- [Expenditure workspace](../expenditure/README.md)
- Canonical rules: [CODING_STANDARDS.md](../../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../../GLOSSARY.md).
