# src/app/api/payroll/runs/

**Scope:** the monthly Payroll Run read and lifecycle actions: read status/readiness, finalize, mark the month paid, and reopen.

The run row is the month's mutex. Slips carry no foreign key to it; every action resolves the run by `month`, `year`, and `run_number = 1`.

## Entry points

| File                                                                                             | Contract                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/runs/route.js)                               | `GET ?month=` returns `run`, `summary`, and `readiness`.                                                                  |
| [finalize/route.js](../../../../../../../src/app/api/payroll/runs/finalize/route.js)             | `POST { month }` validates completeness, locks the month, saves the roster, freezes allocations, records use, and audits. |
| [finalize/route.test.ts](../../../../../../../src/app/api/payroll/runs/finalize/route.test.ts)   | Names every refusal, verifies the write order and rollback on each failure, and pins audit fields.                        |
| [mark-paid/route.js](../../../../../../../src/app/api/payroll/runs/mark-paid/route.js)           | `POST { month, payment_date, payment_reference? }` pays every slip of a finalized month.                                  |
| [mark-paid/route.test.ts](../../../../../../../src/app/api/payroll/runs/mark-paid/route.test.ts) | Date validation, finalized-only, per-slip audit, idempotent replay, and race refusal.                                     |
| [reopen/route.js](../../../../../../../src/app/api/payroll/runs/reopen/route.js)                 | `POST { month }` returns a finalized/paid run to draft.                                                                   |
| [reopen/route.test.ts](../../../../../../../src/app/api/payroll/runs/reopen/route.test.ts)       | Super-admin, paid-slip, legacy `paid`, race, and audit tests.                                                             |
| [route.test.ts](../../../../../../../src/app/api/payroll/runs/route.test.ts)                     | Readiness bases, derived paid state, totals, and February PT.                                                             |

## Read (`GET /runs`)

- `month` is required; `payrollPeriod` accepts `YYYY-MM` or `YYYY-MM-01` and normalizes.
- `run` is null for a month that was never generated.
- `summary` always describes the slips currently on the month, across both streams.
- `summary.is_paid` is derived from the slips on every read. It is never stored on the run.
- `readiness.basis` is `live`, `frozen`, or `legacy`:
  - `live`: draft or no run; counts come from current employment dates and agreements.
  - `frozen`: locked run with a saved finalization roster.
  - `legacy`: locked run without a saved roster; `eligible_count` is null.
- `readiness.people` lists every expected Employee, across both streams, as `ready` or `excluded` with a reason code, a reviewer sentence, and the `fix` link for that reason. Eligible members without a slip are `missing_slip`; `ready_count` is the set Finalize would accept as-is.
- `readiness.slips_outside_roster` names slips that belong to nobody the roster expects, each with its slip link.
- `can_finalize` is a preflight only. Finalize calls the same `reviewPayrollRoster` partition and names the same people.

## Finalize

Permission: `payroll:update`.
Isolation: `withTransaction(..., { isolation: SALARY_WRITE_ISOLATION })`, i.e. READ COMMITTED.

Order of operations, all in one transaction:

1. `findPayrollRun(..., { forUpdate: true })`. No run → `404`; already locked → `409`.
2. `loadPayrollRunRoster(..., { forUpdate: true })` takes the sorted Employee locks and re-reads current terms.
3. Read the month's slips.
4. Partition the roster and slips with `reviewPayrollRoster` — the same partition the completeness read returns: employment-date `review`, `MISSING_PROFILE`, `AMBIGUOUS_PROFILE`, `MISSING_CTC` / `INVALID_CTC`, fully eligible, eligible members without a slip, and slips outside the roster.
5. Refuse with `409` when the eligible set is empty or any gap exists. The body names each person in `missing_employees`, `employees_without_profiles`, `employees_with_ambiguous_salaries`, `employees_with_unpriced_salaries`, `employees_needing_review`, and `slips_outside_roster`.
6. Summarize the exact slip rows that were read. Do not re-read after validation.
7. Guarded `UPDATE payroll_runs ... WHERE id = ? AND status = 'draft'`. `affectedRows = 0` means another request won → `409`.
8. `savePayrollRunRoster`, then `freezeMonthAllocations`.
9. `recordSalaryAgreementUse` for every frozen member, ascending Employee id.
10. `recordPayrollAudit` for the run transition.

Steps 8–10 are postconditions. A failure in the roster, freeze, or use write rolls back the run transition too.
The audit write is best effort; its failure does not undo a finalized month.

## Mark paid

Permission: `payroll:update`.

- `payment_date` must be a real `YYYY-MM-DD`; `2026-02-31` is rejected.
- The run must exist and be exactly `finalized`. A `paid` or draft run is refused.
- The changed set is every slip that is not paid, has a different date, or (when a reference is supplied) a different reference.
- One `UPDATE` covers the whole month and includes `EXISTS (... status = 'finalized')`. A concurrent reopen cannot leave a draft month holding paid slips.
- Each changed slip gets its own audit entry, so a batch is traceable slip by slip.
- An omitted reference binds `NULL`, and `COALESCE` preserves each slip's own reference.
- A month with no slips returns success with `is_paid: false` and writes nothing.
- The route writes nothing to `payroll_runs`; run-level paid remains derived.

## Reopen

Permission: `payroll:update` **and** `session.user.is_super_admin`.

- The super-admin check runs before the month is parsed.
- Reopenable statuses are `finalized` and legacy `paid`.
- Refused while any slip in the month is paid. The message says the month is permanent.
- The guarded `UPDATE` includes `status IN (...)` and `NOT EXISTS (paid slip)`. Both guards are needed: one for a competing reopen/re-finalize, one for a payment landing in the window.
- `affectedRows = 0` re-reads the run to say which guard failed: paid slip or another request.
- On success it clears `finalized_by`, `finalized_at`, and all recorded totals, and audits the prior run snapshot.
- Saved rosters are not deleted. A later finalize appends a new version; older versions remain immutable.

## Workarounds and traps

- Finalize refuses an empty eligible roster. It does not create a locked run with an empty snapshot.
- A locked legacy run has no saved roster. Readiness discloses that; finalize cannot reopen it without the paid-slip gate.
- The finalize audit's `newValues` records the summary and roster version. The old value is `{ status: 'draft' }`.
- Mark-paid does not use one transaction around the read and update. It relies on the guarded `UPDATE ... EXISTS`; audits happen after the write and are best effort.
- Reopen uses the default transaction isolation, unlike finalize and salary writes. Do not add salary writes to this transaction without reviewing the isolation contract.
- The `paid` run status is only a legacy stored value; current code derives paid from slips.
- `run_number > 1` is not supported. One run pays both streams.

## Existing proof

The four suites pin permissions, response contracts, roster partitions, the exact write order, rollback on each postcondition failure, audit fields, best-effort audit, paid derivation, February PT, and race refusals.
They mock the database and module collaborators; they do not prove MariaDB locking or a concurrency run.

## Related context

- [_lib guide](../_lib/README.md) owns the lock helpers, summary, and readiness function.
- [Slips guide](../slips/README.md) owns payment edits and deletion.
- [Generate guide](../../../../../../../src/app/api/payroll/generate/route.js) creates the draft run.
- [ADR-0008](../../../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md).
