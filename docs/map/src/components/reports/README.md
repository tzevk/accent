# src/components/reports

**Scope:** report presentation components for the Project Status matrix and the Employee Report cards.

Both are controlled by report data passed from their pages. They do not fetch.

## Entry points

| File                                                                                             | Role                                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [ActivityStatusMatrix.tsx](../../../../../src/components/reports/ActivityStatusMatrix.tsx)       | A4-landscape activity matrix: one row per person, two columns per date (hours and activity quantity), totals, and an hours-per-quantity ratio. |
| [EmployeeReportCard.tsx](../../../../../src/components/reports/EmployeeReportCard.tsx)           | Sortable per-employee activity table with summary counts and footer totals.                                                                    |
| [EmployeeReportCard.test.tsx](../../../../../src/components/reports/EmployeeReportCard.test.tsx) | Header identity, empty state, columns, row values, date format, totals, sub-activity fallback.                                                 |

## Boundaries and decisions

- `ActivityStatusMatrix` mirrors the data source's shape: `project`, `activity`, `from`, `to`, `dates`, and rows with `days[date]` cells. `activity` is normally "All Activities" because the matrix aggregates them.
- The matrix deliberately prints a fixed document header (`ATS-PIP-CTR-001`, sheet 2 of 2, revision 00). These are report-template constants, not derived facts.
- Print styling lives in a scoped `<style>` block: A4 landscape, 8mm margins, exact colour adjustment, 9px table text, and tight padding. Screen overflow becomes visible in print.
- `EmployeeReportCard` sorts with TanStack Table and starts on Date descending. Totals count planned hours once per distinct `assignment_id`, while actual hours and quantity sum every row.
- "Assign Manhours", "Actual Manhours", and "Unit/Qty" display only on the first row of an assignment in the current sort order; other rows show a dash. The footer still totals the distinct assignment values.
- Dates use `new Date(d + 'T00:00:00')` and en-GB formatting, so date-only report values stay on their calendar day in local time.

## Workarounds and traps

- `EmployeeReportCard` computes Sr. No twice: a per-row `sr_no` in source order and a `srByRowKey` map for the displayed order. The map key includes the displayed index, so it is not a stable business identity.
- The first-row detection scans the sorted rows by `assignment_id` and compares both `sr_no` and `date`. Two assignments with the same id and date are indistinguishable; that is current behavior.
- Header sizes are percentages applied through `getSize()` with `table-layout: fixed`. The sticky header sits at `top-[64px]` to clear the app header.
- The matrix's `<tfoot>` is rendered only when rows exist. An empty report shows the "No work logged" row and no totals.
- The matrix uses vertical `writing-mode` headers; changing cell padding or font size can overlap the rotated labels.
- These cards render report values; they do not prove report queries. The page owns the API and export behavior.

## Related context

- Pages: [src/app/reports/project-status](../../../../../src/app/reports/project-status/page.tsx) and [src/app/reports/employee-report](../../../../../src/app/reports/employee-report/page.tsx). The attendance report also uses `RosterDisclosure` from the components root.
- Attendance punch semantics: [ADR-0029](../../../../adr/0029-attendance-report-in-out-first-last-punch.md).
- [Components root](../README.md).
