# e2e/support/salary-contention

**Scope:** deterministic, browser-free proof of salary transaction ordering on the owned MariaDB. It drives the production command, generation and durable-use seams over separate real connections. It never reimplements pricing, locking or use recording.

## Layout

| File                                                                    | Role                                                                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [index.ts](../../../../../e2e/support/salary-contention/index.ts)       | Barrel for commands, database, fixture and scenarios                                                                                          |
| [commands.ts](../../../../../e2e/support/salary-contention/commands.ts) | Calls `runSalaryCommand`, `generatePayrollSlip` and `recordSalaryAgreementUse` on a caller-owned connection; reads committed state separately |
| [database.ts](../../../../../e2e/support/salary-contention/database.ts) | Owns contention connections, READ COMMITTED checks and observation of real InnoDB lock waits                                                  |
| [fixture.ts](../../../../../e2e/support/salary-contention/fixture.ts)   | Seeds one actor/Employee, allocates a run month, installs real failure triggers and cleans owned rows                                         |
| [scenarios/](scenarios/README.md)                                       | Six named scenarios imported by `salary-contention.spec.ts`                                                                                   |

## Transaction contract

Every scenario starts with the production `beginSalaryWriteTransaction` protocol. That means an explicit per-transaction `READ COMMITTED`, the same protocol salary routes, generation, finalization and use backfill use.

[commands.ts](../../../../../e2e/support/salary-contention/commands.ts) asserts the caller's still-open transaction reports `READ COMMITTED` after a command or generation wrote. A business conflict writes nothing, so it only proves the transaction remains open. `runCommittedCommand` commits both success and conflict; the caller sees the returned outcome.

Reads of committed state use the worker `db` fixture, not the contention connection. That keeps the verifier out of the transaction under test.

## Lock observation

[database.ts](../../../../../e2e/support/salary-contention/database.ts) does not sleep and does not rely on simultaneous promises. It:

1. Opens independent connections through `connectContentionConnection`.
2. Starts a transaction and asserts the isolation level when `INNODB_TRX` exposes it.
3. Polls `SHOW ENGINE INNODB STATUS` for a `LOCK WAIT` block whose statement is the scoped `employees` `FOR UPDATE`.
4. Records the blocked transaction id and, when available, its isolation.
5. Fails if the wait never appears before the deadline.

MariaDB 10.11 can omit a transaction blocked on its first locking read from `INNODB_TRX`. The monitor still lists the wait, so an absent `INNODB_TRX` row is not treated as evidence against it. The helper instead proves the transaction is active.

`withContentionConnections` destroys connections in `finally`; destroying closes the session and InnoDB rolls back, which releases locks even when a query is still blocked. Scenario code settles pending promises before the pool closes. `abandonTransactions` issues every rollback before awaiting any, avoiding a cleanup wait on a lock held by a sibling connection.

`lockPayrollRunRow` takes the month row lock that production write paths take first.

## Fixture

[fixture.ts](../../../../../e2e/support/salary-contention/fixture.ts):

- builds a key from the namespace and test title;
- seeds a role-less, non-super-admin actor and one Payroll employee;
- probes `2026–2031` months and claims a free `(month, year, run_number)` with `run_number = 1`;
- can insert a legacy `salary_structures` agreement for onboarding;
- installs real `BEFORE INSERT` triggers that signal an error for the owned employee, then drops them;
- removes triggers, uses, audits, timelines, salary profiles, legacy rows, slips, runs, employee and user by owned id.

A failed seed cleans up before rethrowing. Cleanup failures are collected and reported without hiding the scenario failure.

## Traps

- `REPEATABLE READ` adds gap locks. The salary write protocol deliberately uses `READ COMMITTED` so independent Employees do not deadlock. Do not change a contention connection to `REPEATABLE READ` to "match" an old test.
- The blocked transaction may be missing from `INNODB_TRX`; use the InnoDB monitor, not a timeout alone.
- Destroy rather than await rollback on a failed barrier, or cleanup can hang behind the lock it was meant to release.
- The fixture uses the real production modules. A schema or command change may require updating the scenario's expected audit ordering or version numbers.
- These tests belong in a dedicated full-suite group. Sharing a database with browser payroll journeys can recreate unrelated contention.

## Related context

- [Salary contention spec](../../../../../e2e/specs/salary-contention.spec.ts)
- [Payroll finalize regression](../../../../../e2e/specs/payroll-finalize-contention.spec.ts)
- [Scenario details](../salary-contention/scenarios/README.md)
- [Canonical browser journey rules](../../../../../e2e/README.md)
- [e2e root map](../../README.md)
