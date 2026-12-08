# src/app/api/payroll/runs/

**Scope:** the monthly Payroll Run read and lifecycle actions: read status/readiness/submission, submit per slip, mark the month paid, and reopen.

The run row is the month's mutex. Slips carry no foreign key to it; every action resolves the run by `month`, `year`, and `run_number = 1`.

## Entry points

| File                                                                                             | Contract                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/runs/route.js)                               | `GET ?month=` returns `run`, `summary`, `readiness`, and per-slip `submission`.                                                              |
| [submit/route.ts](../../../../../../../src/app/api/payroll/runs/submit/route.ts)                 | `POST { month }` attempts every eligible draft slip in its own savepoint and sets `processing`/`finalized`.                                  |
| [submit/route.test.ts](../../../../../../../src/app/api/payroll/runs/submit/route.test.ts)       | Mixed success, stale and negative refusals, savepoint rollback, Timesheet refusal, already-submitted, missing slip, audit failure, and lock. |
| [mark-paid/route.js](../../../../../../../src/app/api/payroll/runs/mark-paid/route.js)           | `POST { month, payment_date, payment_reference? }` pays every submitted slip of a completed finalized month.                                 |
| [mark-paid/route.test.ts](../../../../../../../src/app/api/payroll/runs/mark-paid/route.test.ts) | Date validation, finalized-and-all-submitted gate, per-slip audit, idempotent replay, and race refusal.                                      |
| [reopen/route.js](../../../../../../../src/app/api/payroll/runs/reopen/route.js)                 | `POST { month, reason }` cancels a `processing`/`finalized` run: un-payrolls Timesheets, reverses allocations, deletes slips, returns draft. |
| [reopen/route.test.ts](../../../../../../../src/app/api/payroll/runs/reopen/route.test.ts)       | Super-admin, required reason, validation, mapped refusals, and transaction ownership.                                                        |
| [_lib/payroll-reopen.ts](../../../../../../../src/app/api/payroll/_lib/payroll-reopen.ts)        | The cancel-and-redo command: snapshots, un-payroll, `reopened` event, slip deletion, and the #496 release seam.                              |
| [route.test.ts](../../../../../../../src/app/api/payroll/runs/route.test.ts)                     | Readiness bases, per-slip submission lists, derived paid state, totals, and February PT.                                                     |

The submit implementation lives in [_lib/payroll-submit.ts](../../../../../../../src/app/api/payroll/_lib/payroll-submit.ts); the route owns auth and the transaction.

## Read (`GET /runs`)

- `month` is required; `payrollPeriod` accepts `YYYY-MM` or `YYYY-MM-01` and normalizes.
- `run` is null for a month that was never generated.
- `summary` always describes the slips currently on the month, across both streams. It adds `submitted_slips` and `unsubmitted_slips`.
- `summary.is_paid` is derived from the slips on every read. It is never stored on the run.
- `submission` is the #494 contract:
  - `{ complete, eligible_count, submitted_count, unsubmitted_count, submitted[], unsubmitted[] }`.
  - `submitted` lists every recorded slip, with `slip_id`, `employee_id`, `employee_code`, `name`, `net_pay`, and `submitted_at`.
  - `unsubmitted` names every expected roster member without a submitted slip, with one `reason` / `reason_label`. Eligible drafts keep their precise reason (`stale_draft`, `negative_net_pay`, `slip_already_paid`, `slip_on_hold`, `not_submitted`); an eligible member with no draft is `missing_slip`; an expected member whose employment dates or pay agreement still need review is named with that roster reason (for example `salary_profile_missing`) and its `fix` link. A slip outside the roster is `slip_outside_roster`.
  - `complete` is true only when the eligible roster is non-empty, every expected member has a submitted slip, and no draft slip is left in the month. An unresolved expected member keeps `complete` false; a roster `excluded` member (not employed in the month) does not.
  - A finalized/paid run reads its saved roster; a legacy run with no saved roster derives the lists from its slips and reports `eligible_count: null`.
- `readiness.basis` is `live`, `frozen`, or `legacy`:
  - `live`: draft, processing, or no run; counts come from current employment dates and agreements.
  - `frozen`: finalized/paid run with a saved submission roster.
  - `legacy`: finalized/paid run without a saved roster; `eligible_count` is null.
- `readiness.people` lists every expected Employee, across both streams, as `ready` or `excluded` with a reason code, a reviewer sentence, and the `fix` link for that reason. Eligible members without a slip are `missing_slip`; `ready_count` is the set Submit can record as-is.
- `readiness.slips_outside_roster` names slips that belong to nobody the roster expects, each with its slip link.
- `can_finalize` is a preflight only. Submission calls the same `reviewPayrollRoster` partition and names the same people.

## Submit

Permission: `payroll:update`.
Isolation: `withTransaction(..., { isolation: SALARY_WRITE_ISOLATION })`, i.e. READ COMMITTED.

Order of operations, all in one transaction:

1. `findPayrollRun(..., { forUpdate: true })`. No run → `404`; `finalized`/`paid` → `409`; `draft` or `processing` is accepted.
2. `loadPayrollRunRoster(..., { forUpdate: true })` takes the sorted Employee locks and re-reads current terms.
3. Read the month's slips and partition the roster with `reviewPayrollRoster`; only fully eligible members are attempted. Every expected member outside that set is named as an unsubmitted blocker with the roster reason and fix link.
4. Load `loadDraftReview` once for the unsubmitted slips, so a stale draft is refused by the source that moved. Submitted slips are never re-reviewed.
5. Load the per-slip allocation sources once (`loadAllocationFreezeSources`), so each slip freezes only itself without re-reading the month.
6. For each expected member, in Employee order:
   - Not currently eligible (employment dates or agreement gap) → name it as an unsubmitted blocker and continue; do not open a savepoint.
   - Already submitted → count it as submitted, no savepoint.
   - No slip → `missing_slip`, no savepoint.
   - Otherwise open `SAVEPOINT payroll_slip_<id>` and:
     1. Re-read the slip `FOR UPDATE`.
     2. Refuse paid/hold, stale provenance, or negative `net_pay` with a named reason.
     3. `markTimesheetPayrolled({ submissionId, payrollSlipId, now, db })` on the caller's connection; a `not_found` / `already_payrolled` / `superseded` result refuses the slip.
     4. `UPDATE payroll_slips SET submitted_at = ?, submitted_by = ? WHERE id = ? AND submitted_at IS NULL AND payment_status NOT IN ('paid','hold')`; `affectedRows !== 1` refuses the slip.
     5. `freezeSlipAllocation` writes that slip's next allocation version, shares, and `frozen` event.
     6. `recordSalaryAgreementUse` writes durable `payroll_finalization` use for the member's agreement and month (a duplicate use is a no-op).
     7. `recordPayrollAudit(..., action: 'submit', required: true)`.
   - Release the savepoint on success; on any failure `ROLLBACK TO SAVEPOINT`, then `RELEASE SAVEPOINT`, and name the slip under `unsubmitted`.
7. A draft slip outside the roster is named as `slip_outside_roster` and keeps the month partial; it cannot be submitted because no eligible member owns it.
8. `complete = eligible.length > 0 && unsubmitted.length === 0`, where `unsubmitted` includes the named unresolved expected members from step 3.
9. Guarded `UPDATE payroll_runs ... WHERE id = ? AND status IN ('draft','processing')`:
   - partial → `processing`, `processed_by/at`, totals 0;
   - complete → `finalized`, `processed_by/at`, `finalized_by/at`, and the month totals from `summarizeSlipRows`.
10. On complete, `savePayrollRunRoster` saves the exact submitted roster.
11. Best-effort `submit` audit on the run records the status, counts, and roster version.

A failed savepoint leaves no submission, allocation, Timesheet `payrolled`, or use evidence for that slip. The other savepoints commit with the transaction.

## Mark paid

Permission: `payroll:update`.

- `payment_date` must be a real `YYYY-MM-DD`; `2026-02-31` is rejected.
- The run must exist and be exactly `finalized`.
- Every slip of the month must have `submitted_at`; a legacy finalized run with an unsubmitted slip is refused with `unsubmitted_slips`.
- The changed set is every submitted slip that is not paid, has a different date, or (when a reference is supplied) a different reference.
- One `UPDATE` covers the whole month and includes `submitted_at IS NOT NULL` and `EXISTS (... status = 'finalized')`. A concurrent reopen cannot leave a draft month holding paid slips.
- Each changed slip gets its own audit entry, so a batch is traceable slip by slip.
- An omitted reference binds `NULL`, and `COALESCE` preserves each slip's own reference.
- A month with no slips returns success with `is_paid: false` and writes nothing.
- The route writes nothing to `payroll_runs`; run-level paid remains derived.

## Reopen

Permission: `payroll:update` **and** `session.user.is_super_admin`; a non-blank `reason` is required.

- The super-admin check runs before the month is parsed; `month` and `reason` are validated before any transaction opens.
- Reopenable statuses are `processing`, `finalized`, and legacy `paid`. A `draft`/`cancelled` run has nothing to cancel.
- Refused while any slip in the month is paid. The message says the month is permanent. An unpaid submitted month is the correct path; a Payroll Correction is refused until the slip is paid.
- Refused while the financial month is closed (`409 month_closed`): the allocation reversal would rewrite closed figures, so finance must revise the close first.
- The guarded `UPDATE` includes `status IN (...)` and `NOT EXISTS (paid slip)`. Both guards are needed: one for a competing reopen, one for a payment landing in the window.
- `affectedRows = 0` re-reads the run to say which guard failed: paid slip or another request.
- Order, all on the caller's transaction after the run row lock:
  1. Load the slips `FOR UPDATE`, refusal if any is paid.
  2. `closeRefusalForMonth`; refusal writes nothing.
  3. Write the **required** `reopen` audit snapshot: prior run summary, latest saved roster version, and every slip's full figures/provenance plus its latest allocation identity. Audit failure rolls everything back.
  4. Un-payroll each linked Timesheet version through `unpayrollForSlip` on the same connection, audited per slip, so the RESTRICT FK allows deletion.
  5. Insert one `reopened` `payroll_allocation_events` row per slip with its full allocation/share snapshot, then delete the shares and allocations.
  6. `deleteReopenedSlips` deletes the month's slips (withdrawing publication) and the run returns to a cleared draft: `processed_*`, `finalized_*`, and all five totals cleared.
- `deleteReopenedSlips(context)` is the #496 seam: it releases the removed slips' Additional Salary reservations/applied links and slip adjustments before the DELETE, on the same connection. A paid correction source cannot exist here because corrections require payment and a paid slip refuses reopen.
- Saved rosters and Salary Use Protection are not deleted. A later complete submit appends a new roster version; older versions remain immutable.

## Workarounds and traps

- Submission refuses an empty eligible roster: it cannot create a completed run with an empty snapshot.
- A `processing` run is locked for slip deletion, but Draft Review, Generate of missing drafts, and another Submit are still allowed so a failed or blocked Employee can be fixed and completed. Submitted rows are skipped or refused, never repriced.
- A locked legacy run has no saved roster. Readiness and submission disclose that; it is not backfilled.
- The run-level submit audit is best effort. Each slip's `submit` row is required, because without attribution the recorded slip is not defensible.
- Mark-paid does not use one transaction around the read and update. It relies on the guarded `UPDATE ... EXISTS`; audits happen after the write and are best effort.
- Reopen uses the default transaction isolation, unlike submit and salary writes. Do not add salary writes to this transaction without reviewing the isolation contract.
- The `paid` run status is only a legacy stored value; current code derives paid from slips.
- `run_number > 1` is not supported. One run pays both streams.

## Existing proof

The route suites pin permissions, response contracts, roster partitions, per-slip savepoints, rollback on each postcondition failure, publication, payment gates, audit fields, best-effort audit, paid derivation, February PT, and race refusals.
They mock the database and module collaborators; [payroll-submit.integration.test.ts](../../../../../../../src/app/api/payroll/_lib/payroll-submit.integration.test.ts) proves partial success and savepoint rollback against a disposable MariaDB.

## Related context

- [_lib guide](../_lib/README.md) owns the lock helpers, summary, readiness, and the submit service.
- [Slips guide](../slips/README.md) owns payment edits and deletion.
- [Generate guide](../../../../../../../src/app/api/payroll/generate/route.js) creates the draft run.
- [ADR-0008](../../../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md), [ADR-0039](../../../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md).
