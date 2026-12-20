# src/app/api/payroll/runs/

**Scope:** the monthly Payroll Run read and lifecycle actions: read status/readiness, finalize, mark the month paid, and reopen.

The run row is the month's mutex. Slips carry no foreign key to it; every action resolves the run by `month`, `year`, and `run_number = 1`.

## Entry points

| File                                                                                                             | Contract                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/runs/route.js)                                               | `GET ?month=` returns `run`, `summary`, and `readiness` (with the whole-month roster review: `roster`, `blockers`, `stream_counts`; and `stale_employees` from #510).                                                                                                                                                                                                     |
| [finalize/route.js](../../../../../../../src/app/api/payroll/runs/finalize/route.js)                             | `POST { month }` validates completeness, locks the month, saves the roster, freezes allocations, records use, and audits.                                                                                                                                                                                                                                                 |
| [finalize/route.test.ts](../../../../../../../src/app/api/payroll/runs/finalize/route.test.ts)                   | Names every refusal, verifies the write order and rollback on each failure, and pins audit fields.                                                                                                                                                                                                                                                                        |
| [mark-paid/route.js](../../../../../../../src/app/api/payroll/runs/mark-paid/route.js)                           | `POST { month, payment_date, payment_reference? }` pays only outstanding slips of a finalized month.                                                                                                                                                                                                                                                                      |
| [mark-paid/route.test.ts](../../../../../../../src/app/api/payroll/runs/mark-paid/route.test.ts)                 | Date validation, finalized-only, per-slip audit, idempotent replay, and race refusal.                                                                                                                                                                                                                                                                                     |
| [deputation-payout/route.ts](../../../../../../../src/app/api/payroll/runs/deputation-payout/route.ts)           | `GET ?month=` payout buckets (`eligible`, `awaiting_receipt`, `unpayable`, `paid_count`) from recorded stamps + exact receipts; awaiting rows include `project_id`/`project_name` for the missing receipt blocker. `POST { month, payment_date, payment_reference?, acknowledged: true, slip_ids }` pays exactly the acknowledged eligible set under the run lock (#522). |
| [deputation-payout/route.test.ts](../../../../../../../src/app/api/payroll/runs/deputation-payout/route.test.ts) | Gates, acknowledgement, stale-list and repeated all-paid replay, zero-hour bypass, malformed-stamp refusal, per-slip audit.                                                                                                                                                                                                                                               |
| [reopen/route.js](../../../../../../../src/app/api/payroll/runs/reopen/route.js)                                 | `POST { month }` returns a finalized/paid run to draft.                                                                                                                                                                                                                                                                                                                   |
| [reopen/route.test.ts](../../../../../../../src/app/api/payroll/runs/reopen/route.test.ts)                       | Super-admin, paid-slip, legacy `paid`, race, and audit tests.                                                                                                                                                                                                                                                                                                             |
| [route.test.ts](../../../../../../../src/app/api/payroll/runs/route.test.ts)                                     | Readiness bases, whole-month roster review (both streams, partial months, named blockers, frozen snapshots), derived paid state, totals, and February PT.                                                                                                                                                                                                                 |

## Read (`GET /runs`)

- `month` is required; `payrollPeriod` accepts `YYYY-MM` or `YYYY-MM-01` and normalizes.
- `run` is null for a month that was never generated.
- `summary` always describes the slips currently on the month, across both streams.
- `summary.is_paid` is derived from the slips on every read. It is never stored on the run.
- `summary.regular_payment` (#520) is `{ headcount, paid_slips, unpaid_net_pay, outstanding: [{ id, name, employee_code }] }` over only the slips regular payment may pay: those whose `calculation_snapshot` carries no deputation stamp (`hasDeputationStamp`, `src/lib/payroll-deputation.ts` — the fail-closed presence classifier the payment guards use). The whole-run figures above stay whole-run, so a month whose only unpaid slips are deputation reads `regular_payment.outstanding: []` while `summary.unpaid_net_pay` still counts them.
- `readiness.basis` is `live`, `frozen`, or `legacy`:
  - `live`: draft or no run; counts come from current employment dates and agreements.
  - `frozen`: locked run with a saved finalization roster.
  - `legacy`: locked run without a saved roster; `eligible_count` is null.
- `can_finalize` is a preflight only. Finalize independently validates and names people.
- `readiness.roster`/`blockers`/`stream_counts`/`partial_month_count` are the #506 whole-month review: every expected employee in both pay streams with employment dates and partial-month flags, plus each blocker named with its corrective action. No stream parameter exists, so the slips filter cannot hide them. Frozen reviews derive only from the saved snapshot; legacy reviews are empty.
- On the live basis, each eligible missing-slip member is priced read-only through `loadPayrollDraftCalculation`; when its draft is blocked, its `missing_slip` blocker is replaced (in top-level `blockers` and `roster.blockers`) by the draft blockers grouped per code with the first message, action and a day count for repeated per-day time blockers. A ready draft keeps `missing_slip` and the Generate action, and a draft-calculation error becomes `payroll_draft_unavailable`.
- `readiness.stale_employees` (#510) names saved drafts whose recorded calculation no longer matches current terms/time evidence, or that carry no calculation snapshot (`[{ employee_id, employee_name, reason }]`, reason a code such as `missing_snapshot`/`terms_changed`), computed live through the shared `loadStalePayrollEmployees` loader. Frozen and legacy bases return `[]` — locked history is never a stale draft. A non-empty list forces `can_finalize` false. The route also normalizes the field to `[]` when a basis omits it.

## Finalize

Permission: `payroll:update`.
Isolation: `withTransaction(..., { isolation: SALARY_WRITE_ISOLATION })`, i.e. READ COMMITTED.

Order of operations, all in one transaction:

1. `findPayrollRun(..., { forUpdate: true })`. No run → `404`; already locked → `409`.
2. `loadPayrollRunRoster(..., { forUpdate: true })` takes the sorted Employee locks and re-reads current terms.
3. Partition the roster:
   - employment-date `review`,
   - `MISSING_PROFILE`,
   - `AMBIGUOUS_PROFILE`,
   - explicit Pay Basis terms missing/conflicting (`pay_basis_missing`, `monthly_earnings_missing`, `hourly_wage_missing`, `pay_basis_conflicting`, #514; CTC never gates),
   - fully eligible.
4. Read the month's slips. Compute members without a slip and slips outside the roster, and recheck old/stale drafts (#510) with `loadStalePayrollEmployees(db, month, members, slips)` — the same loader readiness uses, now on the locked roster and slips.
5. Refuse with `409` when the eligible set is empty or any gap exists, stale drafts included. The body names each person in `missing_employees`, `employees_without_profiles`, `employees_with_ambiguous_salaries`, `employees_with_unpriced_salaries`, `employees_needing_review`, `slips_outside_roster`, and `stale_employees`. A stale draft is never finalized as it stands and never overwritten here; HR regenerates that employee explicitly first.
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
- The changed set is every regular slip (no deputation stamp, #520) that is not paid, has a different date, or (when a reference is supplied) a different reference. Deputation slips are never in the batch; their payout is the separate #522 action.
- The batch runs in one transaction holding the run row `FOR UPDATE` (#514), serialising with Reopen and individual slip payments.
- One `UPDATE` covers the whole month and includes `EXISTS (... status = 'finalized')`. A concurrent reopen cannot leave a draft month holding paid slips.
- Each changed slip gets its own audit entry, so a batch is traceable slip by slip.
- An omitted reference binds `NULL`, and `COALESCE` preserves each slip's own reference.
- A month with no slips returns success with `is_paid: false` and writes nothing.
- The route writes nothing to `payroll_runs`; run-level paid remains derived.

## Deputation payout

Permission: `GET payroll:read`, `POST payroll:update`. Logic lives in [`src/server/deputation-settlement.ts`](../../../../../../../src/server/deputation-settlement.ts); this route only gates, validates shape, and maps `DeputationSettlementError` to status/code.

- Eligibility is the slip's recorded parseable deputation stamp naming its own month, plus — for positive hours — the full client receipt for that exact project and month. Confirmed zero hours need no receipt; a stamp that is present but malformed/mismatched is `unpayable` and is refused by both payment paths.
- POST pays exactly the acknowledged eligible set, re-derived under the run lock (`SELECT ... FOR UPDATE`, run must be `finalized`) in one transaction, with a guarded update and one required audit entry per newly paid slip. A changed eligible scope is `409 deputation_payout_stale`; a repeated all-paid request replays `200` with `updated: 0` and rewrites nothing.
- The run header is still never written: run-level paid remains derived from all slips, deputation included.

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
- Mark-paid runs in one transaction under the run lock and relies on the guarded `UPDATE ... EXISTS` as a belt-and-braces check; its per-slip audits are still best effort inside that transaction.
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
