# src/app/reports/manhours-billing

**Scope:** the Manhours Billing client page, its server data source, its Excel builders, and their tests. The HTTP routes live in [src/app/api/reports/manhours-billing](../../../../../../src/app/api/reports/manhours-billing/route.ts) and [download](../../../../../../src/app/api/reports/manhours-billing/download/route.ts).

## Purpose

Bill one project and period from two records of work: the Project Manhours tab's monthly hours (including external/deputation members) and the effective Logged Hours in `logged_activity_assignments.daily_entries`. The monthly view is a client statement; the annual view is an April–March matrix of hours, employee cost, client billing, and P&L.

## Entry points

- [page.tsx](../../../../../../src/app/reports/manhours-billing/page.tsx) is the client page. It fetches metadata, switches between monthly and annual views, renders the statement/matrix, and requests the export blob.
- [data-source.ts](../../../../../../src/app/reports/manhours-billing/data-source.ts) is server-only. It exports pure transforms plus `fetchBillingMeta`, `fetchBillingData`, and `fetchAnnualBillingData`.
- [excel-template.ts](../../../../../../src/app/reports/manhours-billing/excel-template.ts) builds both workbooks. ExcelJS is a server external package, so keep this module server-only.
- [data-source.test.ts](../../../../../../src/app/reports/manhours-billing/data-source.test.ts) pins the arithmetic and salary states; [excel-template.test.ts](../../../../../../src/app/reports/manhours-billing/excel-template.test.ts) pins the workbook disclosures.

## Boundaries and decisions

| Area              | Contract                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inputs            | Project-tab entries are parsed first. Its `monthly_hours` are year-less FY keys mapped to a calendar month. Assignment hours fill a person's month only when their tab hours are zero, which prevents double counting.                                                                                                                                                                |
| Employee identity | Use `resolveLoggedHoursEmployeeId` from `@/lib/logged-hours-source`: a recorded assignment `employee_id` wins, then the Employee link on the user account. Contact email is never an identity source.                                                                                                                                                                                 |
| Monthly rate      | A recorded project rate (tab row or per-Employee config) wins. Otherwise the row is priced from its covering Salary Profile; hourly, daily, and custom stored rates are used before monthly CTC. The amount uses the unrounded salary rate; `employee_charges` shows the 2dp rate.                                                                                                    |
| Salary period     | `selectReportSalary` anchors at month start, or the verified joining date for a mid-month joiner. There is no latest/future fallback; missing, ambiguous, missing-CTC, and invalid-CTC states stay explicit. See [ADR-0001](../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md) and [ADR-0036](../../../../../../docs/adr/0036-effective-dated-salary-revisions.md). |
| Money             | `@/lib/money` performs every money operation on Decimal values. TDS is profile `tds_percentage`, otherwise 10%; `pnl_after_deductions` uses net payable, while `pnl_tds` uses gross amount.                                                                                                                                                                                           |
| Annual pricing    | A configured project rate prices every month. Without one, each month uses its own covering agreement. A month with hours but no usable rate has `monthly_company_cost = null` and contributes no cost or P&L; its hours stay visible.                                                                                                                                                |
| Disclosure        | `ReportSalaryEvidence` records the selected agreement and gap; `ReportSalarySummary` counts the population. `unavailable` means unpriced, never zero, so totals are marked partial rather than hiding rows. See [GLOSSARY.md](../../../../../../GLOSSARY.md).                                                                                                                         |
| Payroll boundary  | This report estimates employee cost from project rates and Salary Profile CTC. It does not read recorded Payroll Slip employer cost; contrast [ADR-0016](../../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md).                                                                                                                                             |

## Workarounds and traps

- The tab reader normalizes pre-rename `rate_company`/`rate_accent` keys to `rate_employee`/`rate_client`. Keep the old meaning inverted if you touch stored data; the parser deliberately does not expose those names.
- A profile `tds_percentage` of `0` is falsy here and becomes the 10% fallback. The test "defaults TDS to 10%" pins that behaviour.
- Metadata maps tab-only months with the **current** FY, so an older FY's tab-only months may not appear in the monthly month picker even though its annual matrix is selectable.
- Optional table reads (`employees`, `employee_salary_profile`, assignments) are caught and degrade to empty data. A database failure can therefore look like "no rows" rather than an API error.
- The monthly salary chip and annual star come from evidence/null cost, not from zero values. Excel writes `Unknown` into salary-dependent monthly cells while leaving hours and client charges intact; the annual sheet stars a row with an unpriced month.
- The client page redeclares the API row types locally. Change the payload in both `data-source.ts` and `page.tsx`, or the browser silently reads stale fields.
- Export failures are written to the console; the page has no inline export error state.

## Files

| File                                                                                                | Role                                                             |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [data-source.ts](../../../../../../src/app/reports/manhours-billing/data-source.ts)                 | Pure row/total/annual transforms plus the server fetchers        |
| [excel-template.ts](../../../../../../src/app/reports/manhours-billing/excel-template.ts)           | Monthly and annual ExcelJS workbooks, salary notes, file names   |
| [page.tsx](../../../../../../src/app/reports/manhours-billing/page.tsx)                             | Filters, KPI cards, statement/matrix, print styles, export       |
| [data-source.test.ts](../../../../../../src/app/reports/manhours-billing/data-source.test.ts)       | Arithmetic, merges, annual matrix, period-effective salary cases |
| [excel-template.test.ts](../../../../../../src/app/reports/manhours-billing/excel-template.test.ts) | Unknown cells, partial totals, salary disclosure text            |

## Related context

- [Reports index](../README.md); JSON/export routes above; shared money and hour readers: [money.ts](../../../../../../src/lib/money.ts), [logged-hours.ts](../../../../../../src/lib/logged-hours.ts), [salary-ctc.ts](../../../../../../src/lib/salary-ctc.ts), [salary-profile-timeline.ts](../../../../../../src/lib/salary-profile-timeline.ts).
- Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md).
