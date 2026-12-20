# src/app/api/payroll/

**Scope:** payroll generation, month runs, slips, component rates, salary agreements, exports, and the admin PDF. The payroll pages live under `src/app/admin/payroll/`; the shared calculation and snapshot readers live under `src/lib/` and `src/utils/`.

Payroll is a financial snapshot system, not a live recalculation system.
Read [ADR-0008](../../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md), [ADR-0009](../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md), and [ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md) before changing behavior here.

## Entry points

| Area                                                                | Guide or file                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run lifecycle: read, finalize, mark paid, reopen                    | [runs/](runs/README.md)                                                                                                                                      |
| Shared run lock, audit, company-sheet projection                    | [_lib/](_lib/README.md)                                                                                                                                      |
| Slip listing, payment edits, deletion, company sheet                | [slips/](slips/README.md)                                                                                                                                    |
| Component-rate CRUD and current values                              | [schedules/](schedules/README.md)                                                                                                                            |
| DA schedule facade and current DA                                   | [da-schedule/](da-schedule/README.md)                                                                                                                        |
| Salary agreement commands and directory reads                       | [salary-profile/](salary-profile/README.md)                                                                                                                  |
| Generate/preview a month                                            | [generate/route.js](../../../../../../src/app/api/payroll/generate/route.js)                                                                                 |
| Signed adjustments from paid slips (#515): record/list              | [adjustments/route.ts](../../../../../../src/app/api/payroll/adjustments/route.ts)                                                                           |
| HR time review: day minutes, evidence, confirmations                | [time-review/route.ts](../../../../../../src/app/api/payroll/time-review/route.ts)                                                                           |
| Daily overtime preview: fixed-480 split at explicit rates           | [overtime-preview/route.ts](../../../../../../src/app/api/payroll/overtime-preview/route.ts)                                                                 |
| Monthly earnings preview: payable days, prorated components         | [monthly-preview/route.ts](../../../../../../src/app/api/payroll/monthly-preview/route.ts)                                                                   |
| Income tax evidence: period openings, prior slips, HR resolution    | [income-tax-evidence/route.ts](../../../../../../src/app/api/payroll/income-tax-evidence/route.ts)                                                           |
| Supplementary Frappe inputs: reviewed terms and Timesheet approvals | [frappe-inputs/route.ts](../../../../../../src/app/api/payroll/frappe-inputs/route.ts)                                                                       |
| Supplementary draft adjustment: line edit, recalculation, repricing | [slips/adjust/route.ts](../../../../../../src/app/api/payroll/slips/adjust/route.ts)                                                                         |
| Supplementary later-month corrections: record/list                  | [corrections/route.ts](../../../../../../src/app/api/payroll/corrections/route.ts)                                                                           |
| Supplementary accounting journals: preview/generate/list/cancel     | [journals/route.ts](../../../../../../src/app/api/payroll/journals/route.ts)                                                                                 |
| Supplementary statutory files: EPF/ECR/ESI/LWF and TDS workbook     | [statutory/route.ts](../../../../../../src/app/api/payroll/statutory/route.ts), [tds/route.ts](../../../../../../src/app/api/payroll/statutory/tds/route.ts) |
| Bulk slip PDF                                                       | [bulk-pdf/route.js](../../../../../../src/app/api/payroll/bulk-pdf/route.js)                                                                                 |
| Excel pay sheet                                                     | [export-sheet/route.js](../../../../../../src/app/api/payroll/export-sheet/route.js)                                                                         |
| Salary Profile directory projection                                 | [employees-with-profiles/route.js](../../../../../../src/app/api/payroll/employees-with-profiles/route.js)                                                   |
| Test permission/audit helpers                                       | [test-perms.ts](../../../../../../src/app/api/payroll/test-perms.ts), [audit-rows.ts](../../../../../../src/app/api/payroll/audit-rows.ts)                   |
| Cross-route figure proof                                            | [slip-figures.test.ts](../../../../../../src/app/api/payroll/slip-figures.test.ts)                                                                           |

## Authorization

Every exported handler in this subtree calls `ensurePermission(payroll, …)`.
There is no `employees:*` fallback; the tests repeatedly deny an employees-only caller.

- Reads: `payroll:read`.
- Generate, finalize, mark paid, slip payment edits, schedules, salary writes: `payroll:create` / `update`.
- Deletes: `payroll:delete`.
- Reopen: `payroll:update` **and** a session `is_super_admin` check.
- Salary cancellation specifically needs `payroll:delete`; the other salary operations need `payroll:update`.

Do not copy the session check as a resource grant. The manual super-admin check is additional to `ensurePermission`.

## Month lifecycle

1. **Generate** creates the month's `payroll_runs` row as `draft` on first use, then re-reads it with `FOR UPDATE`. Generate, finalize, and reopen serialize on that row.
2. **Finalize** validates the shared monthly roster under the run lock across both streams, names every gap (explicit Pay Basis terms missing/conflicting — never CTC — stale drafts, unresolved inputs, missing/unexpected slips), flips `draft → finalized` with a guarded update, saves the validated roster, freezes employer-cost allocations, records payroll use, and audits the transition in one transaction.
3. **Mark paid** is allowed only on a finalized run, in one transaction under the run lock. It updates every unpaid/differently-paid slip and audits each changed slip. The run's paid state is derived from its slips, never stored. An individual dated payment goes through `PUT /api/payroll/slips` under the same run lock: paid requires a locked run, and a paid slip can never return to unpaid or be deleted.
4. **Reopen** is super-admin-only and refused while any slip is paid. It clears the signed-off totals and returns the run to `draft`; saved rosters remain as history.

Locked statuses are `finalized` and `paid`. A locked month refuses slip generation and slip deletion until reopened.

## Snapshot boundaries

- A Payroll Slip's own columns are its money snapshot. Readers use `slipFigures` / `normalizedSlipFigures` from `src/lib/payroll.js`; they do not re-price a past month from today's Salary Profile ([ADR-0009](../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)).
- `employee_salary_profile` is canonical; `salary_structures` is a read-only period fallback ([ADR-0001](../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md)).
- Salary writes use dated revisions and a payroll-use ledger; a used agreement cannot be edited in place ([ADR-0036](../../../../../../docs/adr/0036-effective-dated-salary-revisions.md)).
- Finalize stores the validated roster and freezes allocations. A later master-data change cannot add salary cost to the locked month.
- The month's DA Component Rate may re-split Basic/DA, but Basic+DA stays the snapshot's amount.

There is no payroll import route in this subtree. The PDF and Excel downloads are the output edges; salary and employee imports live outside these handlers.

## Generate

[generate/route.js](../../../../../../src/app/api/payroll/generate/route.js) has five modes: single `employee_id`, batch `employee_ids`, `all`, `preview`, and single explicit `regenerate: true` (#510).

- All modes use `loadPayrollRunRoster` for membership and the covering Salary Profile, priced through [`payroll-drafts`](../../../server/payroll-drafts/README.md) from explicit Pay Basis terms — never CTC. Preview takes no write lock and marks nothing used. `include_bonus` prices configured bonus only for employees in `bonus_employee_ids` when present; the live readiness payload exposes stream-tagged `bonus_candidates` for the Generate dialog.
- Write modes run in one transaction: lock/create the run, then call `generateMonthlyPayroll`, `generatePayrollSlipsBatch`, or `generatePayrollSlip` with that connection and run id. Blocked employees return in `results.failures` (`{employee_id, employee_name, message, code, reason}`) beside the legacy `results.errors`; valid colleagues still generate.
- New slips persist `calculation_snapshot` v1. `regenerate: true` (single only) replaces an existing draft slip only after the replacement prices ready in the same transaction; paid slips refuse `payroll_slip_paid`.
- A locked run returns `409` before pricing. A lock race maps `ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT` to `409 payroll_run_busy`.
- `PayrollGenerationError` carries the status, code, review reason and, for blocked drafts, `blockers`; the route maps it to JSON.
- The write path does not take an unlocked roster snapshot; the generator owns the roster read and Employee locks.

## Adjustments (#515)

[adjustments/route.ts](../../../../../../src/app/api/payroll/adjustments/route.ts) records and lists traced signed corrections. POST (`payroll:create`, actor from the session) requires an existing PAID original slip, the same employee, a signed non-zero amount, a reason, and a target month later than the original; an optional `idempotency_key` replays to the original row (200 `replayed`, 409 on a conflicting payload) and the unique key holds under concurrent retries. GET (`payroll:read`, filters `employee_id`/`target_month`/`status=pending|applied`) returns each row with its destination verdict: `available`, or `unavailable` with `employee_departed`/`employee_unavailable`/`employee_not_yet_employed`/`target_month_locked`/`destination_paid` — the trace is kept for HR resolution, never dropped. Generation prices pending rows once and marks them applied in the slip transaction (see [payroll-drafts](../../../server/payroll-drafts/README.md)); the original paid slip is never rewritten.

## Bulk PDF

[bulk-pdf/route.js](../../../../../../src/app/api/payroll/bulk-pdf/route.js) requires `payroll:read` and `month`.

- It reads slips with employee identity, resolves one recorded/confirmed salary context per slip, filters by `salary_type`, and normalizes through `normalizeSlips`.
- `renderSlipsPdf` gives one page per slip. A month export uses `Payroll_Slips_YYYY-MM.pdf`; a single-employee export uses the slip filename.
- A month with no matching slips is `404` JSON, not an empty PDF.
- The DA lookup and context resolution happen before rendering; the route does not re-price a slip.

## Export sheet

[export-sheet/route.js](../../../../../../src/app/api/payroll/export-sheet/route.js) requires `payroll:read` and `month`.

- It supports a payroll sheet and a contract sheet. The payroll table has 41 columns (the original 36 plus other deductions, signed adjustments, employer contribution/cost and LWF, #513); the contract table has 5.
- Every money column comes from `recordedSlipComponents` (`@/lib/payroll`): Basic/DA from `slipFigures`, the rest from the slip's stored columns and its recorded `calculation_snapshot` — the overtime amount, the loan/advance/other recoveries split, the signed adjustment and employer costs. February PT stands as stored (never re-priced to a flat ₹300); MLWF/LWF are the stored amounts in every month; TDS is inside total deductions. The sheet never recomputes a total the slip did not record, and does not re-prorate pay for absences ([ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md)).
- Without a snapshot, loan and advance come from the period-effective canonical agreement in the slip's salary context. A later profile does not supply an earlier month's deduction; when the context is not canonical, the slip's stored columns stand.
- Live daily LWP comes from `employee_attendance`. An HD row contributes `leave_days` (for example 0.5). If an employee has no daily rows, the slip's `lop_days` stands.
- The live LWP query is one Drizzle `sql` read over the pooled connection; the rest of the route is raw SQL.
- The contract sheet's in-hand amount is the stored net pay after every deduction, not gross minus TDS alone.
- The response is a native `Response` without `Content-Length`, because compression would make the raw length wrong. Do not add it.
- Tests pin recorded-context loan selection, Contract/Payroll separation, HD fractions, the summary-cache avoidance, and stored February PT/TDS/MLWF/adjustment/employer reconciliation (#513).

## Employees with profiles

[employees-with-profiles/route.js](../../../../../../src/app/api/payroll/employees-with-profiles/route.js) requires `payroll:read` only.

- Query: `date` or `month`, `search`, `stream=payroll|contract|missing`, `page`, `limit`, `include_inactive=1`.
- `parseSalaryDirectoryQuery` rejects invalid dates and pagination before the DB.
- The result is the requested-period agreement state, never the newest agreement as a substitute for an uncovered period.
- Each row is `selected`, `unavailable`, or `ambiguous`; counts separate payroll, contract, missing, and ambiguous.
- The route releases its connection defensively and ignores release errors.

## Time review

[time-review/route.ts](../../../../../../src/app/api/payroll/time-review/route.ts) serves the HR review panel on the Timesheet Report page. GET (`payroll:read`) returns one employee/month from `@/server/payroll-time`: day minutes by source (project, attendance fallback, missing, confirmed zero), evidence, stored confirmations, and blockers; month totals are `null` while blocked. POST (`payroll:update`, actor from the session) confirms fallback minutes or a genuine zero for one day or every eligible day, stamping actor and input fingerprint; `{clear:true, date}` removes one confirmation. There is no employee submission route. Refusals carry stable codes (`day_not_confirmable`, `nothing_to_confirm`, `employee_not_found`, `invalid_month`).

## Overtime preview

[overtime-preview/route.ts](../../../../../../src/app/api/payroll/overtime-preview/route.ts) serves the Daily Overtime Preview panel on the Payroll Run page. GET (`payroll:read`, `employee_id` + `month`) returns one employee/month from `loadOvertimePreview` in `@/server/payroll-time`: Payable Hours summed per Timesheet day and split at a fixed 480 minutes for both Pay Bases, every minute past 480 eligible overtime, monthly pricing `2 × (Basic + DA) ÷ (days in month × 8)` rounded half-up to whole rupees per month, hourly regular + overtime at the Hourly wage, decimal hours and combined hourly `totals.total_amount` (#509, reused by generation #510), and named blockers as data (`fallback_unconfirmed`, `missing_time`, `overtime_basic_da_missing`, `pay_basis_missing`, `salary_agreement_missing`, …). Confirmed zero prices at zero; unresolved time leaves month amounts null. No Overtime rate term is required when the month has no overtime. The read-only preview writes nothing and never reprices a recorded slip.

## Monthly preview

[monthly-preview/route.ts](../../../../../../src/app/api/payroll/monthly-preview/route.ts) serves one employee/month from `@/server/payroll-monthly` under `payroll:read`: salary-sheet paid calendar days (`calendar_payable_days` over `days_in_month`) from attendance/leave inside clipped employment, explicit earning components prorated on that share (partial months rounded to whole rupees), and named blockers (missing attendance, missing/conflicting pay terms, component mismatch). It writes nothing and prices no overtime (reported separately, #509; monthly overtime uses the prorated Basic+DA); recorded slips keep their ADR-0010/ADR-0009 figures. Refusals carry stable codes (`invalid_input`, `invalid_month`, `employee_not_in_month_roster`). Percentage TDS snapshots retain `tds_unrounded`, `tds_base` and `tds_rounding: 'nearest_100'` beside the applied rounded deduction.

## Income tax evidence

[income-tax-evidence/route.ts](../../../../../../src/app/api/payroll/income-tax-evidence/route.ts) serves the HR panel on the Payroll Run page (#512). GET (`payroll:read`, `employee_id` + `month`) returns the resolved tax-period evidence from `@/server/payroll-drafts`: the HR opening row (including the reviewed-exemption flag), summed opening taxable earnings and tax deducted (explicit/missing/unavailable), prior slips in the period, missing-history months, and the pinned slab list. POST (`payroll:update`, actor from the session) upserts the opening row: omitted fields preserve stored values, explicit null clears a figure to missing, explicit zero is recorded evidence, and `tds_exempt` records the reviewed exemption (a selected slab overrides it at pricing time); amounts must be non-negative and the slab a pinned regime. Generation resolves the same evidence inside its transaction, so recording figures unblocks the affected draft on regeneration and stales older drafts through the snapshot evidence fingerprint — recorded slips are never repriced.

## Test helpers

- [test-perms.ts](../../../../../../src/app/api/payroll/test-perms.ts) builds a fake `ensurePermission` that authorizes only listed `resource:permission` keys and returns `403` otherwise. Use it to pin which resource a route consults.
- [audit-rows.ts](../../../../../../src/app/api/payroll/audit-rows.ts) decodes `payroll_audit_logs` INSERT bindings into named fields, so suites assert attribution rather than argument positions.

## Workarounds and traps

- A paid regular slip refuses payment-date and payment-reference changes (`409 payroll_slip_paid`) while accepting identical re-supplies and remarks-only edits; a paid deputation slip refuses every metadata change. Slip deletion in either single or bulk form runs in a transaction, refuses a slip that sources a recorded Frappe correction (`409 payroll_slip_correction_source`), and detaches consumed Frappe corrections plus applied adjustments before deleting.
- Most routes use pooled `release()`; [schedules](schedules/README.md) and [da-schedule](da-schedule/README.md) use `db.end()` or a mix. Do not move a pooled connection across that boundary.
- Generate, finalize, and salary writes use `withTransaction` with `SALARY_WRITE_ISOLATION` (READ COMMITTED). The reason is documented in [salary write isolation](../../../../../../src/lib/salary-write-isolation.ts) and ADR-0036.
- `payrollPeriod` accepts `YYYY-MM` and `YYYY-MM-01` and normalizes to the first of the month. `payroll_slips.month` is a DATE; comparing a short string would miss.
- Route tests mock `@/utils/database` and import the route dynamically. Mock hoisting order matters; DB mocks return `[rows, fields]`.
- The operator guide's status banner was refreshed 2026-12-13 (#503). Its pre-#503 CTC-hours section is labelled historical; do not infer current pricing from that section.

## Existing proof

This subtree has the densest route tests in the API:

- [generate/route.test.ts](../../../../../../src/app/api/payroll/generate/route.test.ts)
- [runs/route.test.ts](../../../../../../src/app/api/payroll/runs/route.test.ts)
- [runs/finalize/route.test.ts](../../../../../../src/app/api/payroll/runs/finalize/route.test.ts)
- [runs/mark-paid/route.test.ts](../../../../../../src/app/api/payroll/runs/mark-paid/route.test.ts)
- [runs/reopen/route.test.ts](../../../../../../src/app/api/payroll/runs/reopen/route.test.ts)
- [slips/route.test.ts](../../../../../../src/app/api/payroll/slips/route.test.ts)
- [slips/salary-context.test.ts](../../../../../../src/app/api/payroll/slips/salary-context.test.ts)
- [slip-figures.test.ts](../../../../../../src/app/api/payroll/slip-figures.test.ts)
- [time-review/route.test.ts](../../../../../../src/app/api/payroll/time-review/route.test.ts)
- [overtime-preview/route.test.ts](../../../../../../src/app/api/payroll/overtime-preview/route.test.ts)
- [monthly-preview/route.test.ts](../../../../../../src/app/api/payroll/monthly-preview/route.test.ts)
- Rate, salary-profile, PDF, export, and directory suites linked from their folder guides.

The suites prove response contracts, permission branches, fixture-driven calculations, and some SQL-shape assertions with a mocked database.
They do not prove MariaDB locks, real PDF bytes, or a production payroll run.
Use the [verification map](../../../../../../docs/agents/verification-map.md) for the wider proof picture.

## Related context

- [Payroll operator guide](../../../../../../docs/app/payroll/operator-guide.md) owns the day-to-day procedure and symptom table.
- [Payroll documentation map](../../../../../../docs/map/docs/app/payroll/README.md) distinguishes current behavior from plans.
- [Company expenditure library](../../../../../../src/lib/company-expenditure/index.ts) consumes finalized payroll allocations.
