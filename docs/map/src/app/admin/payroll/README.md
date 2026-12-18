# src/app/admin/payroll

**Scope:** the monthly Payroll Run dashboard, component and DA rate maintenance, the Salary Profiles workspace, and Payroll Slip directory and detail.

Payroll money is a snapshot. The slip figures stored for the month are the payroll document's own numbers; the run page reads them through `src/lib/payroll` rather than re-deriving a second reading.

## Entry points

| Path                                                                                                                               | Responsibility                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/admin/payroll/page.jsx)                                                                       | Payroll Run. Month + stream picker, completeness, slips, generate/finalize/mark-paid/reopen, Excel/PDF export. |
| [rates/page.jsx](../../../../../../src/app/admin/payroll/rates/page.jsx)                                                           | Component Rates from `/api/payroll/schedules`: PF, ESIC, PT, MLWF, TDS, allowances, insurance, bonus.          |
| [rates/da/page.jsx](../../../../../../src/app/admin/payroll/rates/da/page.jsx)                                                     | DA rate schedule from `/api/payroll/da-schedule`.                                                              |
| [salary-profiles/page.tsx](../../../../../../src/app/admin/payroll/salary-profiles/page.tsx)                                       | Salary Profiles directory; URL holds date, stream, and inactive opt-in.                                        |
| [salary-profiles/[employeeId]/page.tsx](../../../../../../src/app/admin/payroll/salary-profiles/%5BemployeeId%5D/page.tsx)         | Employee profile editor; digit-only id validation and remount key.                                             |
| [salary-profiles/layout.tsx](../../../../../../src/app/admin/payroll/salary-profiles/layout.tsx)                                   | Shared `Navbar` + `SalaryProfileAccess` gate for list and editor.                                              |
| [slips/page.tsx](../../../../../../src/app/admin/payroll/slips/page.tsx)                                                           | Payroll Slips directory. Filters by month, stream, employee name and code; detail links retain the search.     |
| [slips/[id]/page.jsx](../../../../../../src/app/admin/payroll/slips/%5Bid%5D/page.jsx)                                             | Recorded slip details, days, earnings, deductions and net pay. Print Preview uses `PayrollSlipDocument`.       |
| [salary-profiles/admin-shell-access.test.tsx](../../../../../../src/app/admin/payroll/salary-profiles/admin-shell-access.test.tsx) | Proves the admin shell admits `payroll:read` and still denies employee-only access.                            |

## Payroll Run

HR → Payroll Slips requires `payroll:read`. The directory and run both link to the same recorded slip. The detail page returns to the originating view with its month and stream.

Overview shows readiness and draft issues. Employees (`view=employees`) groups the selected stream's sheet with the whole-month roster. Overtime Calculation and Attendance & Salary Calculation are read-only previews. Accounting & Payment groups tax evidence, adjustments and individual payments.
After finalization, Overview shows unpaid net pay across both streams, then the regular-payment remainder and any deputation pay awaiting separate payment after client receipt (#520). The separate payout itself (#522) is offered in Accounting & Payment on a finalized month. Payment changes refresh the run and employee sheet before reporting success.

Queries: `GET /api/payroll/runs?month=` returns run, summary, and readiness (including the whole-month roster review, rendered unfiltered by `PayrollRunRoster`); `GET /api/payroll/slips?month=&salary_type=` returns rows. The Payroll stream requests `include=company-sheet`; Contract does not.

- A month with no run row reads "Not generated".
- `paid` is derived from the slips, not stored on the run. It drops as soon as one slip leaves paid.
- Generate opens `PayrollGenerateDialog`, which adds the explicit bonus opt-in and per-employee selection for the active stream from `readiness.bonus_candidates`; confirming posts `{ month, all: true, salary_type, include_bonus, bonus_employee_ids? }` to `/api/payroll/generate`. It is disabled when the run is finalized. The response's per-employee `results.failures` (`{ employee_id, employee_name, message }`; legacy `results.errors` read the same way) are shown by name with their message, so one blocked employee never hides behind the failed count.
- Finalize re-reads the run, shows eligible count, headcount, gross, deductions, and net, then posts `/api/payroll/runs/finalize`. Finalizing freezes the validated roster and cost allocation and blocks further generation.
- Stale drafts (`readiness.stale_employees`: `{ employee_id, employee_name, reason }`, reason a code such as `terms_changed` or `missing_snapshot`) are counted in Payroll completeness, listed with a humanized reason, and block Finalize in the page handler before any confirmation; Finalize re-checks under the run lock. Each stale employee regenerates only through the explicit per-employee action, which confirms and posts `{ employee_id, month, regenerate: true }` (single only, draft runs only — the button is disabled for a locked month). Ordinary Generate still skips saved slips.
- On Employees, a Payroll Slip picker inspects that slip's recorded `calculation_snapshot` (version 1) through `PayrollCalculationSnapshot`: pay basis, terms sections, and the full JSON. A slip with no snapshot or an older version is flagged as an older draft, never presented as current.
- Mark month paid is available only for a finalized, not-yet-paid run with regular payment outstanding (`summary.regular_payment`); when only deputation slips remain unpaid the bulk action is not offered. `/api/payroll/runs/mark-paid` updates and audits only outstanding regular slips.
  `PayrollPaymentConfirmation` requires explicit acknowledgement of both streams and the common payment date before submission, and quotes only the regular batch: its amount, the named outstanding regular slips, and a note that deputation slips are not included.
- On a locked month, `PayrollIndividualPayment` (#514) records one slip's dated payment ahead of the bulk batch (whole-month regular unpaid picker — deputation slips excluded by their snapshot stamp, #520 — posts `PUT /api/payroll/slips`); the page refetches run and slips on success. Readiness counts agreements without explicit pay terms, never CTC (#514).
- On a finalized month, `DeputationPayout` (#522) is the only deputation payment path: it lists eligible, awaiting-client-receipt and not-payable deputation slips (`GET /api/payroll/runs/deputation-payout?month=`; each `{ id, name, employee_code, net_pay }`, awaiting rows also carry `project_id`/`project_name`, plus `paid_count`) and, after explicit acknowledgement of the exact eligible batch, posts `{ month, payment_date, payment_reference?, acknowledged: true, slip_ids }` to the same endpoint. Awaiting-receipt slips are grouped by project with `DeputationReceiptGate`: HR sees that Finance must record the missing full client receipt, and Finance can record the receipt inline; recording it refreshes eligibility but never pays. Confirmed zero-hour slips arrive eligible without a receipt; receipt alone never pays. On success the page refetches run and slips and the section re-reads its lists before reporting success; a refused (changed-scope) post re-reads the lists too. Regular payment still excludes every deputation slip.
- Reopen is super-admin only, finalized-only, and allowed only while `summary.paid_slips === 0`. It returns the month to draft.
- Completeness distinguishes live eligibility from a frozen roster. A historical `legacy` run has no saved roster and says coverage cannot be verified. Missing-profile and conflicting-agreement counts open the Employees roster (`View employees`), which names each blocked employee with a direct Salary Profiles link; the Salary Profiles directory filters only rows with agreements, so it cannot list missing or ambiguous employees. Inactive employees are payroll candidates by employment dates, not `status`: an inactive employee with no exit date stays visible with an `employment_dates_missing` blocker, an exit-date leaver is included for the covered days, and only an exit before the month excludes them.
- Exports use `/api/payroll/export-sheet` and `/api/payroll/bulk-pdf`, scoped by month and stream.
- February PT is read as stored (#513): no flat-PT substitution anywhere; the PT column and totals show the slip's recorded amounts.
- Below the roster, `MonthlyPayrollPreview` explains one roster employee's monthly earnings (issue #508): salary-sheet calendar paid days (`calendar_payable_days` over `days_in_month`) and prorated explicit components from `/api/payroll/monthly-preview`, with blockers and overtime shown separately. It is a preview only; recorded slip figures above remain the snapshot. In the company-sheet grid, the TDS deduction detail shows the applied rounded entry with its unrounded percentage calculation beside it.
- Above the tabs, `PayrollDraftReview` (#510) shows a red alert for the last Generate's outcome, keyed by month and stream so stale results never carry across switches. When generation fails it names the created/failed count, groups blockers by code with counts and corrective actions, keeps every employee behind a disclosure, and the toast is an error pointing to the blocker list. It also lists old/stale drafts with their reason and explicit Regenerate action; it renders nothing when both are empty and never reprices a slip itself.
- Below the monthly preview, `PayrollAdjustmentForm` (#515) records a signed adjustment from an existing paid slip into the page month (default target) via `POST /api/payroll/adjustments` and lists recorded adjustments with their destination verdict, surfacing unavailable destinations (departed employee, locked or paid target month) instead of dropping them. The adjustment prices into the target slip only at generation/regeneration.
- Company-sheet rows must cover every Payroll-stream row. A mismatch raises a visible warning; amounts remain as recorded.

## Rates

`rates/page.jsx` groups components into Allowances, Statutory, Insurance, and Others.
PT has salary slabs (`min_salary`, `max_salary`). The form picks the value type from the component and posts to `/api/payroll/schedules`; delete uses `?id=`.
`rates/da/page.jsx` posts DA amount, effective dates, and active flag to `/api/payroll/da-schedule`; delete uses `?id=`.
Neither page has a role gate; the APIs own authorization.

## Salary Profiles

The directory route derives `date` (today when absent, empty when malformed), `stream`, and `include_inactive=1`.
`parseSalaryWorkspaceStream` and `salaryWorkspaceHref` own URL vocabulary in `src/components/salary-profiles/`.
Changing filters replaces the history entry.
The editor requires digits only, a safe positive integer, and remounts only when the employee id changes, so a date-only URL change does not discard edits.
The shared layout gate is the one permission check for both pages.

## Workarounds and traps

- Do not recompute Basic, DA, Gross, Deductions, or Net from profile fields on the run page; use `normalizedSlipFigures`. February PT is read as stored — there is no February PT adjustment anywhere (ADR-0009, #513).
- A finalized month is locked; unpaid corrections use the super-admin reopen (refused once any slip is paid) then delete/Regenerate. Paid corrections are signed Payroll Adjustments into a later month (#515), never a reopen or a rewrite.

- `readRun` treats a failed response as three nulls; a read error is surfaced separately by React Query.
- The Contract stream uses its own table and never reads company-sheet projections.
- Slip detail queries the listing endpoint with `id=`; an empty 200 means "not found", which the page states itself.
- `salary-profiles/layout.tsx` relies on the root/admin shell for the main landmark; do not add a second one.

## Related context

- [Admin shell](../README.md), [payroll API](../../api/payroll/README.md), [runs](../../api/payroll/runs/README.md), [slips](../../api/payroll/slips/README.md), [schedules](../../api/payroll/schedules/README.md).
- [Payroll library helpers](../../../lib/README.md) and ADR-0008, ADR-0009, ADR-0036.
- [Payroll document components](../../../components/README.md).
