# src/app/admin/payroll

**Scope:** the monthly Payroll Run dashboard, component and DA rate maintenance, the Salary Profiles workspace, and single Payroll Slip detail.

Payroll money is a snapshot. The slip figures stored for the month are the payroll document's own numbers; the run page reads them through `src/lib/payroll` rather than re-deriving a second reading.

## Entry points

| Path                                                                                                                               | Responsibility                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/admin/payroll/page.jsx)                                                                       | Payroll Run. Month + stream picker, completeness, slips, generate/finalize/mark-paid/reopen, Excel/PDF export.                                                       |
| [rates/page.jsx](../../../../../../src/app/admin/payroll/rates/page.jsx)                                                           | Component Rates from `/api/payroll/schedules`: PF, ESIC, PT, MLWF, TDS, allowances, insurance, bonus. Below the list, the payroll calculation-settings panel (#501). |
| [rates/da/page.jsx](../../../../../../src/app/admin/payroll/rates/da/page.jsx)                                                     | DA rate schedule from `/api/payroll/da-schedule`.                                                                                                                    |
| [salary-profiles/page.tsx](../../../../../../src/app/admin/payroll/salary-profiles/page.tsx)                                       | Salary Profiles directory; URL holds date, stream, and inactive opt-in.                                                                                              |
| [salary-profiles/[employeeId]/page.tsx](../../../../../../src/app/admin/payroll/salary-profiles/%5BemployeeId%5D/page.tsx)         | Employee profile editor; digit-only id validation and remount key.                                                                                                   |
| [salary-profiles/layout.tsx](../../../../../../src/app/admin/payroll/salary-profiles/layout.tsx)                                   | Shared `Navbar` + `SalaryProfileAccess` gate for list and editor.                                                                                                    |
| [slips/[id]/page.jsx](../../../../../../src/app/admin/payroll/slips/%5Bid%5D/page.jsx)                                             | Single slip inspect/print/download via `PayrollSlipDocument`.                                                                                                        |
| [salary-profiles/admin-shell-access.test.tsx](../../../../../../src/app/admin/payroll/salary-profiles/admin-shell-access.test.tsx) | Proves the admin shell admits `payroll:read` and still denies employee-only access.                                                                                  |

## Payroll Run

Queries: `GET /api/payroll/runs?month=` returns run, summary, and readiness; `GET /api/payroll/slips?month=&salary_type=` returns rows. The Payroll stream requests `include=company-sheet`; Contract does not.

- A month with no run row reads "Not generated".
- `paid` is derived from the slips, not stored on the run. It drops as soon as one slip leaves paid.
- Generate posts `{ month, all: true, salary_type }` to `/api/payroll/generate`. It is disabled only on a finalized/paid run. On a `processing` run it is labelled **Generate Missing Slips** and can add only the missing drafts; submitted slips are never touched.
- The Draft review panel lists only slips that are still drafts, including one whose Employee's pay agreement still needs review, and stays available while the run is `processing`.
- Submit re-reads the run, shows eligible count, headcount, gross, deductions, and net, then posts `/api/payroll/runs/submit`. Each successful slip is recorded and freezes its own allocation; a complete run saves the validated roster. A missing agreement or employment input is named in the unsubmitted list instead of silently finalizing.
- Mark month paid is available only for a finalized, not-yet-paid run. It posts every slip's payment date to `/api/payroll/runs/mark-paid`; each slip change is audit-logged.
- Reopen is super-admin only, finalized-only, and allowed only while `summary.paid_slips === 0`. It returns the month to draft.
- Completeness distinguishes live eligibility from a frozen roster. A historical `legacy` run has no saved roster and says coverage cannot be verified.
- The completeness review names every expected Employee as ready or excluded, gives the one reason (employment dates, missing/ambiguous/unpriced agreement, missing slip) and links to the screen that fixes it. Missing, ambiguous, and unpriced agreement counts are shown, and slips outside the roster are listed with their slip link. `PayrollCompleteness` owns this panel; Finalize re-runs the same server review.
- Exports use `/api/payroll/export-sheet` and `/api/payroll/bulk-pdf`, scoped by month and stream.
- February PT is a flat `FEBRUARY_PT`; the column and totals substitute it, while deductions apply `ptAdjustmentFor`.
- Company-sheet rows must cover every Payroll-stream row. A mismatch raises a visible warning; amounts remain as recorded.

## Rates

`rates/page.jsx` groups components into Allowances, Statutory, Insurance, and Others.
PT has salary slabs (`min_salary`, `max_salary`). The form picks the value type from the component and posts to `/api/payroll/schedules`; delete uses `?id=`.
`rates/da/page.jsx` posts DA amount, effective dates, and active flag to `/api/payroll/da-schedule`; delete uses `?id=`.
Below the Component Rates list, `rates/page.jsx` mounts `PayrollCalculationSettingsPanel` from `src/components/payroll/`: recorded effective-dated calculation settings from `GET /api/payroll/calculation-settings`, with the record form shown only when the response reports `canUpdate`. It is a maintenance surface for reviewed settings, not a cutover panel, and recording a row does not enable Payroll Runs.
Neither page has a role gate; the APIs own authorization.

## Salary Profiles

The directory route derives `date` (today when absent, empty when malformed), `stream`, and `include_inactive=1`.
`parseSalaryWorkspaceStream` and `salaryWorkspaceHref` own URL vocabulary in `src/components/salary-profiles/`.
Changing filters replaces the history entry.
The editor requires digits only, a safe positive integer, and remounts only when the employee id changes, so a date-only URL change does not discard edits.
The shared layout gate is the one permission check for both pages.

## Workarounds and traps

- Do not recompute Basic, DA, Gross, Deductions, or Net from profile fields on the run page; use `normalizedSlipFigures` plus the February PT adjustment. ADR-0009 owns the snapshot rule.
- A finalized month is locked; corrections require the super-admin reopen, and reopen is refused once any slip is paid. A `processing` month stays open to Generate of missing drafts and Draft review, but submitted rows are immutable.
- `readRun` treats a failed response as three nulls; a read error is surfaced separately by React Query.
- The Contract stream uses its own table and never reads company-sheet projections.
- Slip detail queries the listing endpoint with `id=`; an empty 200 means "not found", which the page states itself.
- `salary-profiles/layout.tsx` relies on the root/admin shell for the main landmark; do not add a second one.

## Related context

- [Admin shell](../README.md), [payroll API](../../api/payroll/README.md), [runs](../../api/payroll/runs/README.md), [slips](../../api/payroll/slips/README.md), [schedules](../../api/payroll/schedules/README.md).
- [Payroll library helpers](../../../lib/README.md) and ADR-0008, ADR-0009, ADR-0036.
- [Payroll document components](../../../components/README.md).
