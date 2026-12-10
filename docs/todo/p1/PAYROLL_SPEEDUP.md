# Payroll speedup — fast-track the salary run

**Status:** Proposed. Not implemented. **Priority:** P1.

> Scope: make the existing payroll implementation faster to run and faster to
> operate. This does not change pay rules, pay dates or the Salary Profile
> model. "Fast-track salary" here means less waiting between Generate and
> Mark paid, not a new salary calculation.

## Why

Payroll is correct but slow in three places: repeated month reads, one write
per employee, and manual Salary Profile setup. Operators wait at Generate.
The dashboard waits on two month reads. The database scans every assignment
to find one month of logged hours.

Known cost points:

| Cost point                   | Where                                           | Why it is slow                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two month reads on mount     | `src/app/admin/payroll/page.jsx:113` and `:118` | `/api/payroll/runs` reads the month's slips for the summary. `/api/payroll/slips?include=company-sheet` reads them again for the grid.                         |
| One slip insert per employee | `src/utils/payroll-calculator.js:1559-1613`     | `generatePayrollSlipsBatch` batches the reads, then runs `INSERT` plus `recordGenerationUse` inside the loop, one employee at a time.                          |
| Month filter in JavaScript   | `src/utils/payroll-calculator.js:1077-1097`     | `batchGetLoggedHours` selects every assignment that has any daily entries, then filters the requested month in JS. Cost grows with all history, not one month. |
| Wide company sheet           | `src/lib/payroll-company-sheet.ts:116`          | The grid renders 51 columns for every employee. The payload and DOM are large before any row detail opens.                                                     |
| One-at-a-time salary setup   | `/admin/payroll/salary-profiles`                | Creating missing agreements is a per-employee editor flow. A full roster needs many page loads.                                                                |

## Measure first

Do not optimize from this list alone. Record a baseline on a disposable copy
with production-shaped volume:

- First load of `/admin/payroll`, then Generate, Finalize, Mark paid, Excel
  export, and bulk PDF.
- Statement count and wall time for `generatePayrollSlipsBatch`.
- Row count and payload size for `/api/payroll/slips?include=company-sheet`.
- Time for `batchGetLoggedHours` and the Salary Profiles directory bar.

Set explicit targets from the baseline. Example: first useful paint under
1.5 s, Generate under 30 s for 200 employees, and one month-slip read per
dashboard load.

## Proposed work

1. **One month read.** Return the run, summary, readiness and company-sheet
   rows from one endpoint, or share one request-scoped read between the two
   existing routes. Both routes already load the same slips through
   `findMonthSlips`. Remove the duplicate read before touching the SQL.
2. **Batch the writes.** Keep `computePayroll` as the only money path. Replace
   the per-employee `INSERT` with multi-row inserts in bounded batches, and
   write use evidence in bulk. Keep one transaction, ascending Employee lock
   order and the current idempotent duplicate handling.
3. **Month-scoped logged hours.** Measure the assignment scan first. If it
   dominates, read only the requested month from the effective projection.
   Keep the same attribution rules: recorded `employee_id` first, then the
   linked user's `employee_id`; never use display names.
4. **Reuse readiness work.** Generation already loads the locked roster,
   schedules, attendance and hours. Readiness reloads employment and profile
   state. Pass the loaded roster through instead of re-reading it.
5. **Fast salary setup.** Add a reviewed fast path for missing agreements.
   Start from the previous month's agreement, show the CTC and effective date,
   and require explicit confirmation per employee. Never copy a salary
   silently and never invent a CTC. This challenges the "no bulk salary
   writes" non-goal in `docs/app/payroll/salary-profiles-spec.md`; record the
   decision before implementing it.
6. **Operator flow.** When readiness has no blockers, offer one "Review and
   finish" dialog that runs Generate and then Finalize. Keep Mark paid as a
   separate confirmation. Money movement stays explicit.

## Guardrails

- Keep ADR-0009: slip figures are the recorded snapshot. Batch writes must not
  reprice a generated slip.
- Keep ADR-0010: pay is hours-based. Logged Hours come from the effective
  daily attribution, not a cached estimate.
- Use `src/lib/money.ts` for every amount. No floats, no `parseFloat` money.
- Keep the Payroll Run lock. A faster write path must not bypass the month
  lock, the roster freeze or the audit trail.
- Keep existing tests for deadlocks, duplicate slips, reopen and finalize.
  Add a contention case for the batched write path.

## Acceptance

- Baseline and after timings are recorded for each measured action.
- Every slip figure matches the current implementation for the same inputs.
- Generate and Finalize remain atomic and audit each slip.
- No dashboard load reads the same month's slips twice.
- Salary setup still blocks missing or invalid CTCs, and every fast-path row
  is confirmed by an operator.

## References

- [Payroll operator guide](../../app/payroll/operator-guide.md)
- [Salary Profiles spec](../../app/payroll/salary-profiles-spec.md)
- [Payroll Slip snapshot](../../adr/0009-payroll-slip-figures-are-the-snapshot.md)
- [Hours-logged pay basis](../../adr/0010-hours-logged-pay-basis.md)
