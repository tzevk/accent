# src/server/payroll-corrections/

**Scope:** Payroll Correction persistence and the Additional Salary line it applies through a later Payroll Run (#495/#496).

A correction never edits the source Payroll Slip, its Timesheet, or its published figures. It records a signed delta for one supported earning/deduction component and creates one linked Additional Salary line for the first later open payroll month.

## Entry points

| File                                                                                                 | Contract                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [store.ts](../../../../../src/server/payroll-corrections/store.ts)                                   | `recordPayrollCorrection` writes the correction, its Additional Salary line, and a required audit row in the caller's transaction; `listPayrollCorrections` is finance's queue. |
| [apply.ts](../../../../../src/server/payroll-corrections/apply.ts)                                   | Reserve a line for one draft, rebuild that draft's totals exactly once, apply it in the slip's submission savepoint, and release it on reopen/refused submission.               |
| [db-schema.ts](../../../../../src/server/payroll-corrections/db-schema.ts)                           | Drizzle query mappings for `payroll_corrections`, `payroll_additional_salaries`, and `payroll_slip_adjustments`. Not a schema source.                                           |
| [store.integration.test.ts](../../../../../src/server/payroll-corrections/store.integration.test.ts) | Real-MariaDB proof of recording, idempotent replay, unpaid refusal, finance settlement, and source immutability.                                                                |
| [apply.integration.test.ts](../../../../../src/server/payroll-corrections/apply.integration.test.ts) | Real-MariaDB proof of one-time application, stale/new-line refusal, negative net, departed Employee, and reopen release.                                                        |

## Boundaries

- A correction requires a **published and paid** slip. Payment is the permanent state; an unpaid submitted slip is still withdrawable by reopening its run, and the correction's RESTRICT source foreign key must not exist then. A draft or unpaid slip is refused with `slip_not_published` or `slip_not_paid`.
- The source slip is locked `FOR UPDATE` and never written. The Employee is read, not locked, so this path does not join the generation/finalization lock order.
- The destination is the earliest later month with no run or a draft run and no financial close. A former/inactive Employee is still recorded but the line is `finance_settlement`; no later run may reserve it.
- A line is reserved by exactly one draft (`status = 'reserved'`, `reserved_slip_id`). Recalculation releases and re-reserves, then derives the slip totals from its component columns plus the current lines; it never increments in place.
- Submission applies only the lines recorded in the slip's `priced_from` snapshot, inserts `payroll_slip_adjustments`, marks the line and correction `applied`, and audits on the caller's connection. A line added after the draft was priced refuses submission until recalculation.
- The inactive-Employee guard applies only when the slip actually includes a line (or an unrecorded applicable line exists). A normal final slip for a leaver with no correction still submits.
- Slip deletion and reopen release reservations/adjustments on the caller's transaction before the slip row disappears. A paid correction source is never deleted or detached.

## Workarounds and traps

- All new queries here use Drizzle over the shared `mysql2` connection. `FOR UPDATE`, the caller's savepoints, and the joined reads stay in the SQL text; do not wrap them in a nested Drizzle transaction.
- Do not treat `reserved_slip_id` as durable ownership: a released line is still referenced by the draft's `priced_from` snapshot so a recalculation can re-reserve it.
- `hasPendingAdditionalSalaries` counts only payroll-settled pending lines; finance-settled lines never block or price a run.
- A null `reserved_slip_id` from an interrupted race is not proof of availability; the reservation update re-checks status and settlement state.

## Related context

- [Payroll API map](../../../app/api/payroll/README.md) and [runs guide](../../../app/api/payroll/runs/README.md).
- [ADR-0039](../../../../adr/0039-payroll-uses-agreed-pay-bases.md#corrections-frappe-cancel-payroll-entry-and-payroll-correction).
- [Payroll Corrections UI](../../components/payroll/README.md).
