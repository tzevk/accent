# src/components/payroll

**Scope:** the company payroll grid, the printable Payroll Slip document, and the payroll calculation-settings panel.

The grid and the slip render server-produced payroll facts: neither calculates pay, and neither writes payroll state. The settings panel is the exception in this folder: it lists recorded calculation settings and records one explicit row through its hook; it never prices pay or touches a Payroll Run.

## Entry points

| File                                                                                                                       | Role                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [PayrollCompanySheetGrid.tsx](../../../../../src/components/payroll/PayrollCompanySheetGrid.tsx)                           | The Payroll stream's 51-column company sheet, with frozen identity columns, expandable current-attendance and deduction details, and monetary totals.                                                                    |
| [PayrollSlipDocument.jsx](../../../../../src/components/payroll/PayrollSlipDocument.jsx)                                   | The single printable rendering of one month's Payroll Slip: company banner, employee facts, earnings/deductions, totals, and net pay.                                                                                    |
| [PayrollDraftReview.tsx](../../../../../src/components/payroll/PayrollDraftReview.tsx)                     | Draft review on the Payroll Run: Pay Basis, Payable Hours, recorded work, priced lines, stale state, line edit and recalculation with a reason (#493).  |
| [PayrollCutoverPanel.tsx](../../../../../src/components/payroll/PayrollCutoverPanel.tsx)                   | Selects, moves, or clears the agreed-pay cutover month with a required reason; shows the next unused month, server blockers, and review history (#486). |
| [PayrollCompleteness.tsx](../../../../../src/components/payroll/PayrollCompleteness.tsx)                   | The run's expected-roster panel: ready and excluded Employees, named reasons and fix links, and outside-roster slips (#486).                            |
| [PayrollSubmissionStatus.tsx](../../../../../src/components/payroll/PayrollSubmissionStatus.tsx)           | Submitted and unsubmitted lists with named reasons, the partial-run badge, and the submit/remaining actions (#486/#494).                                |
| [PayrollCorrections.tsx](../../../../../src/components/payroll/PayrollCorrections.tsx)                     | On a published, paid slip: recorded corrections and the record form; otherwise finance's pending queue (#495).                                          |
| [PayrollStatutoryExports.tsx](../../../../../src/components/payroll/PayrollStatutoryExports.tsx)           | Statutory reconciliation and filing-file downloads for a finalized month (#501); generating a file submits and remits nothing.                              |
| [PayrollStatutorySelectionPanel.tsx](../../../../../src/components/payroll/PayrollStatutorySelectionPanel.tsx) | Reviewed statutory selection for the activated calculation (#501).                                                                                  |
| [PayrollCompanySheetGrid.test.tsx](../../../../../src/components/payroll/PayrollCompanySheetGrid.test.tsx)                 | Proves column set, slip link, keyboard expansion, attendance-unavailable behavior, and footer totals.                                                                                                                    |
| [PayrollCalculationSettingsPanel.tsx](../../../../../src/components/payroll/PayrollCalculationSettingsPanel.tsx)           | Lists recorded effective-dated calculation settings and records one explicit row (#501): every field required, no defaults, server refusals shown without losing entered values. Mounted below the Component Rates list. |
| [PayrollCalculationSettingsPanel.test.tsx](../../../../../src/components/payroll/PayrollCalculationSettingsPanel.test.tsx) | List/read-only, successful-record payload, overlap refusal with values preserved, blocked empty state, and linked field-error summary over a mocked HTTP boundary.                                                       |

## Boundaries and decisions

- [src/lib/payroll-company-sheet.ts](../../../../../src/lib/payroll-company-sheet.ts) owns the captions, order, cell states, attendance buckets, deduction details, issues, and unavailable reasons. This folder only lays them out.
- Money cells are the recorded Payroll Slip snapshot. Attendance in the expanded row is current evidence and is labelled as such; it must never be presented as a recomputation of the slip.
- Payment state and payment date are shown as recorded metadata and do not change amounts.
- The footer totals only the supported monetary columns listed in `TOTAL_COLUMNS`. A missing row value makes that column show "Not available"; it does not hide totals for other columns.
- `PayrollSlipDocument` takes GROSS, DEDUCTION, and NET from `normalizedSlipFigures(slip)` in [src/lib/payroll.js](../../../../../src/lib/payroll.js), so the screen, listing, and PDF share one derivation. Stored decimal strings remain the source for the component rows.
- A missing or ambiguous salary context adds a notice above the slip figures. The figures stay the recorded snapshot; the document does not offer a repair.
- The slip page at [src/app/admin/payroll/slips/[id]/page.jsx](../../../../../src/app/admin/payroll/slips/[id]/page.jsx) is the only renderer, so one slip has one presentation.
- [ADR-0009](../../../../adr/0009-payroll-slip-figures-are-the-snapshot.md) owns the snapshot rule; [ADR-0010](../../../../adr/0010-hours-logged-pay-basis.md) owns the logged-hours basis visible in the slip header.
- `PayrollCalculationSettingsPanel` only lays out the recorded rows and the record form; [usePayrollCalculationSettings.ts](../../../../src/hooks/usePayrollCalculationSettings.ts) owns the HTTP calls and invalidation, and the calculation-settings route owns authorization and refusal codes. The panel seeds no default values, is not a cutover/activation surface, and does not enable Payroll Runs. An empty list states that pricing stays blocked.

## Workarounds and traps

- The grid sets `table-layout: fixed` and an exact `calc()` width built from three custom properties. Auto layout previously measured Employee Code and Full Name differently from their sticky offsets and caused overlap at 200% zoom. Keep the colgroup, table width, and sticky offsets on the same variables.
- Employee Code and Full Name are the only frozen columns. Row expansion uses the Employee Code button; `aria-controls` exists only while expanded.
- The expanded detail cell uses a sticky `w-[100cqw]` wrapper inside a horizontally scrolling container, so details span the viewport instead of the 51-column table width.
- `SHEET_TABLE_WIDTH` assumes `COMPANY_SHEET_COLUMNS.length - 2` value columns. Adding a text or frozen column requires revisiting those width tokens.
- The slip uses absolute colour values and inline table borders to survive printing. It has no print stylesheet of its own; the page hides its controls with Tailwind `print:hidden` and calls `window.print()`. Check the page's print behavior before changing colours.
- The slip header prints `slip.ctc_used`, `basis_hours`, `logged_hours`, and `hourly_rate` as stored. Do not substitute derived values without checking ADR-0009.
- The grid reads `COMPANY_SHEET_COLUMNS` order for its footer lookup; do not reorder columns locally.
- `src/lib/money.ts` owns decimal arithmetic for totals. Do not sum formatted strings or use floating-point addition for currency.

## Related context

- Company-sheet read model: [src/lib/payroll-company-sheet.ts](../../../../../src/lib/payroll-company-sheet.ts); slip derivation: [src/lib/payroll.js](../../../../../src/lib/payroll.js).
- Payment badges: [src/lib/payment-status.ts](../../../../../src/lib/payment-status.ts).
- Payroll decisions: [ADR-0001](../../../../adr/0001-payroll-salary-profile-canonical.md), [ADR-0008](../../../../adr/0008-payroll-run-lock-and-route-tree.md), [ADR-0016](../../../../adr/0016-project-employee-cost-from-recorded-payroll.md).
- [Components root](../README.md) and the [payroll operator guide](../../../../app/payroll/operator-guide.md).
