# src/app/api/payroll/_lib/

**Scope:** shared payroll route internals: the Payroll Run lock helpers, the payroll audit writer, and the company-sheet projection adapter.

These are not HTTP routes. Their callers are the payroll handlers and tests.

## Files

| File                                                                                                     | Contract                                                                                                                         |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [payroll-run.js](../../../../../../../src/app/api/payroll/_lib/payroll-run.js)                           | Period parsing, run lookup, lock predicates, visibility SQL, slip summary, and readiness.                                        |
| [payroll-submit.ts](../../../../../../../src/app/api/payroll/_lib/payroll-submit.ts)                     | Per-slip submit service: savepoints, publication, allocation freeze, use evidence, required audit, run status.                   |
| [payroll-reopen.ts](../../../../../../../src/app/api/payroll/_lib/payroll-reopen.ts)                     | Cancel-and-redo service: required snapshot, Timesheet un-payroll, `reopened` allocation events, slip deletion seam, draft reset. |
| [payroll-audit.js](../../../../../../../src/app/api/payroll/_lib/payroll-audit.js)                       | One audit writer for Payroll Run, Payroll Slip, Salary Profile, and Component Rate changes.                                      |
| [payroll-audit.test.ts](../../../../../../../src/app/api/payroll/_lib/payroll-audit.test.ts)             | Required-versus-best-effort audit behavior.                                                                                      |
| [company-sheet-projection.ts](../../../../../../../src/app/api/payroll/_lib/company-sheet-projection.ts) | Batched employee, attendance, and holiday evidence for the company-sheet listing.                                                |

## Run lock helpers

- A run is identified by `month`, `year`, and `run_number = 1`. Slips have no FK to the run, so every lock decision resolves the run by month.
- One run covers both Employee Type streams. There are no off-cycle runs; arrears flow into the next month.
- `payrollPeriod` accepts `YYYY-MM` or `YYYY-MM-01` and returns the normalized first-of-month date. It rejects a month outside 01–12.
- `findPayrollRun(db, period, { forUpdate: true })` is the month mutex. Use it only on the connection that owns the write transaction.
- `isRunLocked` is true for `processing`, `finalized`, and `paid`; `isRunSubmittable` is true for `draft` and `processing`. `isRunClosed` is true only for `finalized`/`paid`: a `processing` month still accepts generation of missing drafts.
- `withPayrollRunWriteLock` creates the draft on first write, takes `FOR UPDATE`, refuses a closed (`finalized`/`paid`) run with a `409`-shaped error, and hands the locked connection to the writer. A `processing` run is allowed because generators skip or refuse an existing slip.
- `findAnyLockedRun` protects operations that are not month-scoped, such as deleting every slip.
- `SLIP_VISIBILITY` publishes a slip when the slip itself is submitted (`submitted_at IS NOT NULL`), its month has no run row (grandfathered history), or its run is a legacy `finalized`/`paid` run published before #494. Draft slips and other runs' drafts stay internal; `SLIP_RECORDED_SQL` is the correlated form used by payment writes.
- `findMonthSlips` joins employee identity so a leaver or a soft-deleted employee can still be named during finalize or reopen.
- `payrollSubmissionState` builds the submitted/unsubmitted lists and `complete` flag from a roster and the month's slips. It names every expected member who is not submitted, including one whose employment dates or pay agreement still need review (`submissionBlocker`); only roster `excluded` people are truly not expected and never block completion.
- `summarizeSlipRows` sums the slips' own `slipFigures`, not the contractual `gross` column. It applies the February PT correction for legacy rows; `is_paid` is derived: true only when every slip is paid and at least one slip exists.
- `loadPayrollRunReadiness` returns `basis: 'live' | 'frozen' | 'legacy'`. `live` reads the current roster; `frozen` reads the saved finalization roster; `legacy` refuses to promise an eligible count. `can_finalize` is a preflight, not the final gate.
- `reviewPayrollRoster` is the one server-owned review. It partitions members and slips into the finalize buckets and builds `people` (every expected Employee as `ready`/`excluded` with `reason`, `reason_label`, and `fix`) plus `slips_outside_roster`. Finalize destructures the same result, so the panel and the refusal name the same people. A member without a slip is `missing_slip`; `ready_count` is what Finalize would accept as-is.

## Audit writer

- `performed_by` is always the authenticated session user. A caller-supplied performer is never trusted.
- The caller passes its own connection. Pooled routes reuse their checkout; Component Rate routes call the writer after `commit()` while the handle is open.
- Default behavior is best effort: a missing performer or a failed insert is logged/skipped, and the mutation survives. This matches `logActivity`.
- `required: true` is the exception used by salary commands: an unattributable entry or a failed insert throws, so the caller's transaction rolls back.
- `auditSnapshot` drops `undefined`, `created_at`, and `updated_at`; an empty result becomes `NULL`, not `{}`.
- `entity_type` / `action` values are constrained by migrations; the constants in this file are the source for callers. `payroll_calculation_settings` was widened in by the native migration `20261211070522_payroll_calculation_settings_audit_entity`; the calculation-settings command writes it with `required: true`.
- `performed_at` is not inserted; the column's database default stamps it.

## Company-sheet projection

- This is a read adapter for the Payroll Slip listing, not a second read model. Money comes from the already-normalized slip rows.
- It batches exactly three reads: the returned slips' employees, the month's attendance records, and the month's active holidays.
- It never reads the employee directory, per-row histories, or a wider row set than the listing.
- Source failures are values, not request failures. An employees/attendance/holiday read failure returns `{ state: 'error' }`; the model keeps recorded money and marks only the missing evidence.
- Attendance is consumed as monthly aggregates. Daily records never reach the caller.
- The employee batch deliberately keeps soft-deleted employees who still own a slip, so historical rows keep identity.
- `employees.employee_id` is the business Employee Code, not the biometric/device code. `position` is the company-sheet Designation; the listing's `grade` alias is not used.
- `companySheetCurrentDate` uses the server's local calendar day. The pure model never reads a clock.
- `loadCompanySheetProjection` returns month-level `meta` plus a `Map` keyed by slip id.

## Workarounds and traps

- `withPayrollRunWriteLock` exists for generators called outside a route-owned transaction. The generate route instead performs the same lock steps inline. Do not add a second lock layer inside a route that already holds the run row.
- Readiness `frozen` deliberately does not call the live roster. A future hire must not enter a historical report.
- A locked legacy run has no saved roster; `eligible_count` is null, not zero.
- `processing` is not a generation lock: Generate may add only missing drafts after a partial submit. `isRunLocked` still protects slip deletion and other month writes.
- `summarizeSlipRows` uses `slipFigures` and the money library. Replacing it with raw `gross` or float arithmetic would disagree with the dashboard and PDFs.
- The audit writer's default contract means an audit table outage does not break ordinary payroll edits. That is not true for salary commands.

## Existing proof

[payroll-audit.test.ts](../../../../../../../src/app/api/payroll/_lib/payroll-audit.test.ts) covers required failures, invalid performers, valid writes, and both best-effort paths.
There is no direct test for `company-sheet-projection.ts`; the slips route test exercises it through a mocked connection.
[payroll-submit.integration.test.ts](../../../../../../../src/app/api/payroll/_lib/payroll-submit.integration.test.ts) proves per-slip savepoint rollback on MariaDB; route suites under [runs](../runs/README.md) cover the rest.

## Related context

- [Runs guide](../runs/README.md) uses these helpers for finalize, mark-paid, and reopen.
- [Slips guide](../slips/README.md) uses the projection and figure normalization.
- [ADR-0008](../../../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md), [ADR-0009](../../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md).
