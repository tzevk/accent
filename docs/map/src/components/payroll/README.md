# src/components/payroll

**Scope:** the company payroll grid, the printable Payroll Slip document, the whole-month Payroll Run Roster review, the daily overtime preview, and the monthly earnings preview.

These components render server-produced payroll facts. None calculates pay, and none writes payroll state.

## Entry points

| File                                                                                                       | Role                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [PayrollPeriod.tsx](../../../../../src/components/payroll/PayrollPeriod.tsx)                               | Keeps month and pay stream in the URL when moving between Payroll Run, Payroll Slips and slip detail.                                                  |
| [PayrollCompanySheetGrid.tsx](../../../../../src/components/payroll/PayrollCompanySheetGrid.tsx)           | The Payroll stream's 51-column company sheet, with frozen identity columns, expandable current-attendance and deduction details, and monetary totals. |
| [PayrollSlipDocument.jsx](../../../../../src/components/payroll/PayrollSlipDocument.jsx)                   | The single printable rendering of one month's Payroll Slip: company banner, employee facts, earnings/deductions, totals, and net pay.                 |
| [PayrollRunRoster.tsx](../../../../../src/components/payroll/PayrollRunRoster.tsx)                         | The whole-month roster review: both pay streams, employment dates, partial months, and named blockers with corrective actions. Takes no stream filter. |
| [PayrollCompanySheetGrid.test.tsx](../../../../../src/components/payroll/PayrollCompanySheetGrid.test.tsx) | Proves column set, slip link, keyboard expansion, attendance-unavailable behavior, and footer totals.                                                 |
| [PayrollRunRoster.test.tsx](../../../../../src/components/payroll/PayrollRunRoster.test.tsx)               | Proves both streams, partial months, named blockers, frozen-snapshot presentation, and the legacy no-roster case.                                       |
| [PayrollOvertimePreview.tsx](../../../../../src/components/payroll/PayrollOvertimePreview.tsx)             | The daily overtime and hourly earnings preview (#507/#509): employee picker over the roster members, per-day regular/overtime split at 8 hours, hourly wage/regular-pay column/combined total for hourly staff, and named blockers, fetched from the overtime-preview endpoint. Read-only; never reprices a slip. |
| [PayrollOvertimePreview.test.tsx](../../../../../src/components/payroll/PayrollOvertimePreview.test.tsx)   | Proves the 10h monthly ₹600 overtime display, hourly ₹1,600 regular + ₹600 overtime + ₹2,200 total, unreviewed candidate amounts, missing-rate flags, employee-switch refetch, and the empty month.   |
| [MonthlyPayrollPreview.tsx](../../../../../src/components/payroll/MonthlyPayrollPreview.tsx)               | Monthly earnings preview for one roster employee: payable days, prorated components, blockers, and overtime shown separately. Fetches its own preview.   |
| [MonthlyPayrollPreview.test.tsx](../../../../../src/components/payroll/MonthlyPayrollPreview.test.tsx)     | Proves the employee picker, ready/blocked rendering, and the empty-roster state.                                                                       |
| [PayrollDraftReview.tsx](../../../../../src/components/payroll/PayrollDraftReview.tsx)                     | #510: stale drafts from `readiness.stale_employees` (named, humanized reason codes, explicit per-employee Regenerate) and the last Generate's named failures. Renders nothing when both lists are empty; disabled for locked months. |
| [PayrollDraftReview.test.tsx](../../../../../src/components/payroll/PayrollDraftReview.test.tsx)           | Proves named stale/failure rendering, the Regenerate callback, locked/regenerating disabled states, reason-code labels, and `generationFailuresFromResults` (new `failures[]` and legacy `errors[]`). |
| [PayrollCalculationSnapshot.tsx](../../../../../src/components/payroll/PayrollCalculationSnapshot.tsx)     | #510: inspection of one Payroll Slip's recorded `calculation_snapshot` (version 1) — pay basis, terms/time/money sections, and full JSON. No snapshot or an older version reads as an older draft. Accepts object or JSON-string snapshots. |
| [PayrollCalculationSnapshot.test.tsx](../../../../../src/components/payroll/PayrollCalculationSnapshot.test.tsx) | Proves version 1 summary + full JSON, JSON-string parsing, and the missing/older-version older-draft flags. |
| [PayrollIncomeTaxEvidence.tsx](../../../../../src/components/payroll/PayrollIncomeTaxEvidence.tsx)             | #512: HR entry for one roster employee's tax-period income-tax evidence — resolved opening figures, prior slips, missing-history months, slab choice and opening amounts, fetched from the income-tax-evidence endpoint and saved back to it. Blank means missing (the draft blocks by name); 0 is explicit evidence. |
| [PayrollIncomeTaxEvidence.test.tsx](../../../../../src/components/payroll/PayrollIncomeTaxEvidence.test.tsx)   | Proves period/figure/missing-history rendering, stored-figure prefill, and saving explicit figures including zero. |
| [PayrollSlipDocument.test.tsx](../../../../../src/components/payroll/PayrollSlipDocument.test.tsx)                 | Proves stored February PT and net verbatim, the snapshot overtime amount, loan/advance/other recoveries, the signed adjustment line, and employer contribution/cost (#513). |
| [PayrollAdjustmentForm.tsx](../../../../../src/components/payroll/PayrollAdjustmentForm.tsx)             | #515: record a signed adjustment from an existing paid slip into a later open month (paid-slip picker, signed amount, reason, target month, one idempotency key per form session) and list recorded adjustments with their destination verdict, including unavailable ones. Mounted on the Payroll Run page; posts only, never reprices. |
| [PayrollIndividualPayment.tsx](../../../../../src/components/payroll/PayrollIndividualPayment.tsx)         | #514: record one slip's dated payment in a locked month (whole-month unpaid picker + payment date, posts `PUT /api/payroll/slips`); shows the server refusal verbatim and drops the slip from the picker on success. |
| [PayrollIndividualPayment.test.tsx](../../../../../src/components/payroll/PayrollIndividualPayment.test.tsx) | Proves only unpaid slips are offered, the dated paid post shape, the recorded callback, and refusal-keeps-payable. |
| [PayrollAdjustmentForm.test.tsx](../../../../../src/components/payroll/PayrollAdjustmentForm.test.tsx)   | Proves the signed post shape, unavailable-destination surfacing, same-key retry after failure, and the recorded list. |

## Boundaries and decisions

- [src/lib/payroll-company-sheet.ts](../../../../../src/lib/payroll-company-sheet.ts) owns the captions, order, cell states, attendance buckets, deduction details, issues, and unavailable reasons. This folder only lays them out.
- `PayrollRunRoster` only lays out the `readiness.roster`/`blockers` payload from `GET /api/payroll/runs` (built by `src/lib/payroll-run-roster.ts`). It receives no stream filter, so the dashboard's Payroll/Contract slips toggle cannot hide a whole-month blocker. Frozen runs render the saved snapshot; legacy runs state that no roster was saved.
- `PayrollOvertimePreview` is independent of the slips table: it takes the selected month and the roster members, fetches `GET /api/payroll/overtime-preview` for the chosen employee, and only formats the server's per-day minutes, decimal hours and amounts. Hourly agreements add the Hourly wage line, a per-day Regular pay column and the combined Total hourly pay; blockers arrive as data and are listed with their actions; unreviewed candidate time is labelled, never priced as settled pay.
- `MonthlyPayrollPreview` fetches `GET /api/payroll/monthly-preview` for the picked roster member and only lays out that preview; it never recalculates pay or writes slips. Its failure is local to the section.
- `PayrollDraftReview` and `PayrollCalculationSnapshot` (#510) likewise only lay out server facts: the stale list, generation failures, and the recorded snapshot JSON. The page owns the explicit `{ employee_id, month, regenerate: true }` post; neither component reprices or overwrites a slip. Stale reason codes (`missing_snapshot`, `snapshot_version_unsupported`, `agreement_changed`, `terms_changed`, `statutory_changed`, `income_tax_changed`, `adjustments_changed`, `time_changed`) are humanized by `staleReasonLabel`; unknown/prose reasons show as recorded.
- `PayrollIncomeTaxEvidence` (#512) writes HR opening figures to the income-tax-evidence endpoint and invalidates its own query. It never prices a deduction — generation resolves the same evidence server-side, and a saved change stales affected drafts through their snapshot fingerprint instead of repricing them.
- `PayrollCalculationSnapshot` also lays out the traced `adjustments[]` (#515): label/amount, original slip id, reason and recording actor, read from the recorded snapshot only. `PayrollAdjustmentForm` writes only the adjustment record — never a slip.
- `PayrollIndividualPayment` (#514) writes only the payment fields of one slip through the slips PUT; the run lock, paid-only-on-locked-month and never-unpay rules are the server's, and its refusal text is shown as returned.
- Money cells are the recorded Payroll Slip snapshot. Attendance in the expanded row is current evidence and is labelled as such; it must never be presented as a recomputation of the slip.
- Payment state and payment date are shown as recorded metadata and do not change amounts.
- The footer totals only the supported monetary columns listed in `TOTAL_COLUMNS`. A missing row value makes that column show "Not available"; it does not hide totals for other columns.
- `PayrollSlipDocument` takes GROSS, DEDUCTION, and NET from `recordedSlipComponents(slip, { figures: normalizedSlipFigures(slip) })` in [src/lib/payroll.js](../../../../../src/lib/payroll.js), so the screen, listing, both PDFs, Excel, and the Reports slip view share one recorded-components derivation (#513). Stored columns and the calculation snapshot remain the only money sources; nothing is re-priced.
- A missing or ambiguous salary context adds a notice above the slip figures. The figures stay the recorded snapshot; the document does not offer a repair.
- The slip page at [src/app/admin/payroll/slips/[id]/page.jsx](../../../../../src/app/admin/payroll/slips/[id]/page.jsx) is the only renderer, so one slip has one presentation.
- [ADR-0009](../../../../adr/0009-payroll-slip-figures-are-the-snapshot.md) owns the snapshot rule; [ADR-0010](../../../../adr/0010-hours-logged-pay-basis.md) owns the logged-hours basis visible in the slip header.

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
