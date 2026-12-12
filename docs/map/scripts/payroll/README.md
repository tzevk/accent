# scripts/payroll

**Scope:** the tracked salary-use rollout audit and backfill for issue #452, plus the disposable MariaDB proof and the synthetic Frappe payroll reference for issue #501.

This is an operational CLI plus pure policy. Dry-run is the default. Only `--apply` records durable use evidence, and it records through the shared store helpers rather than copying their SQL.

## Frappe reference

The [reference guide](../../../../scripts/payroll/reference/README.md) owns
reproduction, evidence status, and the pinned statutory outputs.

| File                                                                                                                                                 | Responsibility                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [cases.json](../../../../scripts/payroll/reference/cases.json)                                                                                       | Synthetic inputs and an Accent-only blocker case.                                                                                                                         |
| [expected.json](../../../../scripts/payroll/reference/expected.json)                                                                                 | Captured upstream outcomes for the cases, with provenance.                                                                                                                |
| [capture.sh](../../../../scripts/payroll/reference/capture.sh), [capture.py](../../../../scripts/payroll/reference/capture.py)                       | Start a disposable WSL site and extract calculated slips and files.                                                                                                       |
| [comparison.ts](../../../../scripts/payroll/reference/comparison.ts), [comparison.test.ts](../../../../scripts/payroll/reference/comparison.test.ts) | Validate the common output shape and report field-level differences.                                                                                                      |
| [component-parity.test.ts](../../../../src/server/payroll/component-parity.test.ts)                                                                  | Direct differential parity for the captured non-statutory cases through the real Accent calculator; statutory and tax cases are excluded by name until their stages land. |

## Files

| File                                                                                   | Responsibility                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [salary-use-backfill.ts](../../../../scripts/payroll/salary-use-backfill.ts)           | Audit plan, evidence classification, recorder contract, CLI, store adapter.                                                                                                                                                                                                            |
| [salary-use-backfill.test.ts](../../../../scripts/payroll/salary-use-backfill.test.ts) | Pure policy and honest in-memory recorder tests.                                                                                                                                                                                                                                       |
| [db-proof-501.ts](../../../../scripts/payroll/db-proof-501.ts)                         | Disposable MariaDB proof for Payroll Agreement copy/retry/review, submitted Timesheet evidence, persisted calculation settings (record/list command: audit attribution, overlap/locked/recorded refusals, concurrent writers, successor closing), and hourly pricing (#501, ADR-0040). |

## Target

The CLI has no default target. It imports `resolveSafetyTarget` and `connectReader` from the Leads harness. That means the host must be loopback, the name must contain `integration`, and operational names are refused. Read the five `INTEGRATION_DB_*` values from the shell.

Required tables are `employee_salary_profile`, `employee_salary_payroll_use`, `employee_salary_timelines`, `payroll_slips`, and `payroll_audit_logs`. `salary_structures` and `payroll_run_rosters` are optional. A missing required table fails before the audit.

## Audit policy

Agreements come from `employee_salary_profile` and `salary_structures`. Only active, non-cancelled rows are eligible. Malformed identities, invalid effective dates, and inverted ranges are reported as findings.

The agreement audit reports:

- Overlapping effective ranges.
- Missing canonical CTC on a salary profile.
- Invalid CTC values.
- A zero canonical CTC beside a positive legacy gross.

Evidence comes from Payroll Slips, frozen Payroll Run roster members, and Payroll Slip audit rows, including deleted slips. Salary Profile and Salary Structure mutation audits are deliberately not payroll use.

For each Employee/month, the classifier prefers roster evidence, then slip, then audit. It accepts an exact agreement only when one distinct source-qualified identity survives. Conflicting identities, no identity, or an unknown month become explicit ambiguity. It never guesses an agreement or invents a month.

Existing use rows are indexed separately for exact and ambiguous protection. Re-running the plan reports already protected units instead of writing duplicates.

## Apply behaviour

`--apply` groups exact and ambiguous units by Employee. Each Employee runs at `SALARY_WRITE_ISOLATION_SQL`, then one transaction. The recorder calls `recordSalaryAgreementUse` or `recordSalaryUseAmbiguity` from `src/lib/salary-profile-store.ts`. The store helpers are idempotent.

The script never edits agreement terms, deletes history, or backdates a link. It records `actorId: null` because the operator is not an application user.

Application helpers use extensionless imports. A Node `registerHooks` resolver adds `.ts` or `.tsx` only for relative specifiers without an extension. The store is imported after that hook is active.

## CLI

```text
node --experimental-strip-types scripts/payroll/salary-use-backfill.ts
node --experimental-strip-types scripts/payroll/salary-use-backfill.ts --apply
node --experimental-strip-types scripts/payroll/salary-use-backfill.ts --employee 12 --employee 19
```

`--employee` is repeatable and deduplicated. Unknown arguments and non-positive ids fail. `--help` prints usage.

The output is JSON: command, mode, loopback target name, employee scope, the full audit plan, and the apply result when requested. Driver details are suppressed unless the message starts with the script's or the harness's own prefix.

## Tests

The test file uses a real in-memory recorder that models the unique Employee/month/source-qualified-agreement identity. It proves:

- Exact slip evidence is protected.
- Salary mutation audits are not use.
- Exact and ambiguous writes happen once and replay as already protected.
- Conflicting slip provenance becomes ambiguity.
- Unknown-month audit evidence stays blocking.
- Overlap, missing CTC, and zero-CTC findings do not change terms.
- Canonical and legacy agreements with the same id stay distinct.

The tests do not run the store or a database. Live apply proof remains a disposable-database exercise.

## Disposable MariaDB proof (#501)

`db-proof-501.ts` owns one throwaway loopback database (name must contain `integration`, resolved through the Leads safety resolver with sentinel branch names so no `.env` is read; every app database branch is pinned to it before application modules load). It refuses an existing database, runs all migrations through the shared runner, then exercises the real code: agreement copy, copy retry, review, copy-after-review, cancelled-copy refusal, Timesheet preview/submit/resubmit/version-2, cancelled-assignment exclusion, explicit-zero versus missing months, persisted-settings gating and pricing, the settings record command (required audit row, overlapping retry, locked-run and recorded-slip refusals, two concurrent records admitting one writer, a successor closing its predecessor, and the merged list), a priced hourly revision from submitted hours, pre-feature hourly terms resolving unreviewed, and independent stored-row reads. The legacy `employee_salary_profile` definition and synthetic rows are snapshotted before and after and must be identical. The database is dropped afterwards unless `--keep` is passed.

```text
node --experimental-strip-types scripts/payroll/db-proof-501.ts
```

It found that mysql2 returns the JSON columns of `payroll_agreements` already parsed, so the agreement reads and the first-review `review_history` reuse must accept parsed values as well as stored text.

## Related context

- [Money and payroll](../../../../CODING_STANDARDS.md#money-and-payroll) owns CTC precedence and money helpers.
- [ADR-0036](../../../adr/0036-effective-dated-salary-revisions.md) owns effective-dated salary revisions.
- [Salary profile store](../../../../src/lib/salary-profile-store.ts) owns the durable use and timeline writes.
- [Salary timeline](../../../../src/lib/salary-profile-timeline.ts) owns agreement resolution at a month anchor.
- [Payroll operator guide](../../../app/payroll/operator-guide.md) owns the HR workflow this rollout protects.
