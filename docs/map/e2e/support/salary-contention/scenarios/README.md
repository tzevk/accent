# e2e/support/salary-contention/scenarios

**Scope:** the six scenarios behind `salary-contention.spec.ts`, plus the payroll-finalize cleanup regression. Each owns one namespaced Employee and a dedicated setup connection. The worker `db` fixture remains the committed-state reader.

## Files

| File                                                                                                   | Scenario(s) and proof                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [context.ts](../../../../../../e2e/support/salary-contention/scenarios/context.ts)                     | Shared lifecycle: seed keyed fixture, open `setup`, always clean, surface scenario and cleanup failures. Also provides committed `create-initial` and `abandonTransactions`                            |
| [lock-ordering.ts](../../../../../../e2e/support/salary-contention/scenarios/lock-ordering.ts)         | Correction before generation: generation waits, then prices the committed 45,000 correction. Generation before correction: the blocked correction gets `stale_version`, then `used` on a fresh version |
| [version-conflicts.ts](../../../../../../e2e/support/salary-contention/scenarios/version-conflicts.ts) | One expected version accepts one different-month mutation and the loser stays untouched. A real audit or use trigger failure rolls back profile, slip and timeline writes                              |
| [use-retention.ts](../../../../../../e2e/support/salary-contention/scenarios/use-retention.ts)         | Deleting the draft slip and reopening the run does not unlock a used future month; revision/correction stay refused. Legacy-only onboarding cannot backdate a historical initial agreement             |
| [finalize-teardown.ts](../../../../../../e2e/support/salary-contention/scenarios/finalize-teardown.ts) | Finalization roster save and an unrelated fixture teardown both commit; the CI deadlock regression stays fixed                                                                                         |
| [index.ts](../../../../../../e2e/support/salary-contention/scenarios/index.ts)                         | Barrel used by the spec                                                                                                                                                                                |

## Lifecycle and isolation

[context.ts](../../../../../../e2e/support/salary-contention/scenarios/context.ts) seeds a fixture keyed by the test title, so parallel retries do not share Employee rows or triggers. It provides:

- `commandContext(fixture, now)`: the actor and trusted command date;
- `createInitialAgreement`: committed create-initial with expected timeline version 0;
- `abandonTransactions`: rolls back every connection before awaiting a pending command;
- a `finally` that ends the setup connection and reports cleanup separately.

Each scenario opens its own contention connections. The worker `db` fixture is never used as a competing writer.

## What each proof depends on

- **Lock ordering**: both actors must be doing real transactions. The observer must see the second session blocked on `employees FOR UPDATE`; a command that never blocks fails the test. The correction writes first, generation waits, and the committed result carries the corrected CTC.
- **Expected versions**: the correction and cancellation both start from version 2 for different months. One commits; the other must return `stale_version` without changing its row. A later caller can cancel the untouched revision with version 3.
- **Failure rollback**: triggers raise on `payroll_audit_logs` or `employee_salary_payroll_use`. The profile update, version advance, slip and use must all disappear. Removing the trigger and retrying must succeed.
- **Use retention**: generation creates durable use, finalization records the same use idempotently, then the slip is deleted and the run reopened. The used month still blocks correction and revision. A legacy agreement row remains active after canonical onboarding.
- **Finalize versus teardown**: a Proxy gates the teardown fixture at its Employee-profile `DELETE`. The finalizer already holds the roster/profile locks. Both promises settle; the saved roster is correct and the teardown run, slips and rosters are gone.

## Traps

- The finalize scenario must await both consumers even if one fails. Otherwise a deadlock victim is misreported or cleanup waits on a rolled-back session.
- `finalize-teardown` treats the profile DELETE as the gate because the earlier empty roster DELETE already holds its `REPEATABLE READ` gap under the old protocol. The current teardown uses the READ COMMITTED salary-write protocol.
- Trigger names are derived from the namespace and validated against a safe pattern. Drop them in `finally` and keep them in the fixture's owned list.
- Do not replace observed lock waits with sleeps or `Promise.all` timing.
- The scenarios import production seams. A command contract change can change audit order, version numbers or classifications; update the assertion, not the production seam.
- Keep these scenarios in their own full-suite group. Mixed browser payroll fixtures can add unrelated roster contention.

## Related context

- [Salary contention harness](../README.md)
- [Salary contention spec](../../../../../../e2e/specs/salary-contention.spec.ts)
- [Finalize contention spec](../../../../../../e2e/specs/payroll-finalize-contention.spec.ts)
- [Canonical browser journey rules](../../../../../../e2e/README.md)
- [e2e root map](../../../README.md)
