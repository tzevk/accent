# src/app/api/payroll/calculation-settings/

**Scope:** the authorized HTTP surface for recording and listing effective-dated Frappe payroll calculation settings (#501, ADR-0040). The operator UI is `PayrollCalculationSettingsPanel` on the Component Rates page; no activation or Payroll Run creation lives here.

## Entry points

| File                                                                                         | Contract                                                                                     |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [route.ts](../../../../../../../src/app/api/payroll/calculation-settings/route.ts)           | `GET` lists recorded settings; `POST` records one explicit decision for an effective window. |
| [route.test.ts](../../../../../../../src/app/api/payroll/calculation-settings/route.test.ts) | Permission gates, session actor, strict body, refusal/status mapping.                        |

The server command is `recordPayrollCalculationSettings` / `listPayrollCalculationSettings` in [src/server/payroll](../../../../server/payroll/README.md). The route passes only a pooled connection, validated input, and the session actor id.

## Authorization and input

- `GET` requires `payroll:read` and reports `canUpdate` from `payroll:update` for the panel's record form.
- `POST` requires `payroll:update` and a positive session actor id (`401` otherwise).
- The body is the strict `payrollCalculationSettingsCommandSchema`: every field explicit, no defaults, no client-supplied id/version/performer. Values reuse the stored reader's semantics (enums, real booleans, half-day fraction in `[0, 1]`, `effectiveTo` null or on/after `effectiveFrom`), plus a required trimmed `reason` of at most 500 characters.
- Domain refusals return `{ success: false, error, code }` with their own status; unexpected failures return a generic `500`.

## Write rules owned by the command

- The command owns the transaction (the route must not wrap it in `withTransaction`). A MariaDB named lock serializes writers — including the first insert into the empty table — and is held across the commit. The transaction runs at `SALARY_WRITE_ISOLATION` (READ COMMITTED).
- Overlapping stored windows refuse (`payroll_calculation_settings_overlap`). The one successor exception mirrors Payroll Agreements: a sole open-ended predecessor starting earlier is closed at the day before the new window, with its settings values never edited.
- A locked (`finalized`/`paid`) Payroll Run month or a recorded Payroll Slip in the protected range refuses with `409`. For a successor the protected range runs from the new start to the end of time, because closing the predecessor withdraws its later coverage.
- Every decision writes a required `payroll_calculation_settings` audit row (create, and update for the closed predecessor) in the same transaction, carrying the session actor and reason. That entity value needs the native audit-enum migration applied before any write.
- `GET` merges each row's reason/actor from its create audit row; rows written directly in SQL before this surface list `reason: null` / `recordedBy: null`. A malformed stored row fails the list closed.
- Nothing here creates a Payroll Run, enables the new calculation, or touches `employee_salary_profile`.

## Existing proof

Route tests mock only the command's IO functions. Command tests in `calculation-settings.test.ts` use a fake connection (lock, transaction, overlap, successor, locked/recorded refusals, audit attribution). `scripts/payroll/db-proof-501.ts` exercises the same command against disposable MariaDB 10.11, including concurrent writers admitting exactly one.
