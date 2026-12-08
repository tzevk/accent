# src/app/api/payroll/salary-profile/

**Scope:** the Salary Profiles command surface and its payroll-authorized read projections: one employee's timeline, a batch directory, and one period resolution.

These routes are the HTTP boundary over `src/lib/salary-profile-commands/` and `src/lib/salary-profile-directory.ts`. They do not calculate pay or choose agreements themselves.

## Entry points

| File                                                                                                   | Contract                                                                |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| [route.ts](../../../../../../../src/app/api/payroll/salary-profile/route.ts)                           | `POST` explicit salary commands; `GET` one employee's timeline.         |
| [route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/route.test.ts)                 | Permission mapping, actor, DTOs, conflict status, timeline permissions. |
| [batch/route.js](../../../../../../../src/app/api/payroll/salary-profile/batch/route.js)               | Requested-period batch read.                                            |
| [batch/route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/batch/route.test.ts)     | Payroll-only access and query rejection before DB.                      |
| [resolve/route.ts](../../../../../../../src/app/api/payroll/salary-profile/resolve/route.ts)           | One employee's period resolution.                                       |
| [resolve/route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/resolve/route.test.ts) | Payroll-only access, required id, 404, date/month conflict.             |

The workspace pages live under `src/app/admin/payroll/salary-profiles/`.

## Commands (`POST /salary-profile`)

Body: `operation` is one of `create-initial`, `correct`, `revise`, `cancel`.

- Malformed JSON or an unknown operation returns `400` before any transaction.
- The operation is validated before authorization, so an invalid command never becomes a permission decision.
- `cancel` requires `payroll:delete`; the other operations require `payroll:update`.
- A missing or invalid session user id returns `401`; the route will not run a write without a real performer.
- The command runs in `withTransaction(..., { isolation: SALARY_WRITE_ISOLATION })`.
- `runSalaryCommand` applies the dated revision, version, overlap, use-protection, and cancellation rules.
- Non-cancel operations carry the optional agreed Pay Basis: `pay_basis` (`monthly` or `hourly`) plus its matching `agreed_monthly_gross` or `agreed_hourly_wage`. Omitted fields preserve stored terms; all three NULL is the legacy agreement. A deliberate zero is valid, and the inactive amount is stored as NULL.
- The response carries `operation`, `agreement_id`, `timeline_version`, `classification`, `effective_from`, and `effective_to`.
- A domain refusal maps its own status, error message, code, and details. A stale version is a `409`.

There is no legacy `id` upsert and no hard delete. A same-date overwrite is deliberately absent ([ADR-0036](../../../../../../../docs/adr/0036-effective-dated-salary-revisions.md)).

## Timeline (`GET /salary-profile`)

Query: required positive `employee_id`; optional `date` and `month`.

- `payroll:read` is the only gate.
- `getPermissionsFor(user, payroll)` is used only to tell the reader whether update/delete actions are available. It does not widen access.
- `withDb` supplies the connection; `readSalaryTimeline` returns the employee identity, server date, as-of date, month, timeline version, permissions, use state, basis, leave usage, agreement list, current selection, and legacy current state. Each agreement carries `pay_terms`.
- An agreement without a Pay Basis reads `pay_terms.legacy: true`; the API never infers a basis or amount from CTC or a legacy gross.
- A missing employee returns `404`.
- A date and month conflict is rejected by the reader.

## Batch and resolve reads

Both require `payroll:read` only. An employees-only caller is denied.

- **Batch:** `ids` is an optional comma-separated integer list; omit it for employees with any active agreement. `date` or `month` selects the period; supplying both is `400`. `full=1` returns the full normalized profile instead of the lightweight subset.
- Each requested live employee gets an explicit `selected` / `unavailable` / `ambiguous` entry. A missing or future-only agreement is never replaced by the newest row. A selected entry exposes its `pay_terms`.
- `missing_ids` reports ids that did not resolve to an employee.
- **Resolve:** `employee_id` is required. `date` or `month` selects the period. The response includes the covering source-qualified agreement, classification, disclosed CTC, agreed pay terms, use state, and timeline version.
- Resolve returns `404` for an employee that is not live.
- A future-only agreement does not stand in for an uncovered historical period.

## Workarounds and traps

- `POST` validates the body and operation before authorization. A malformed write therefore returns `400` even without a session; only a well-formed operation reaches the permission gate.
- The route passes only `{ actorId }` to `runSalaryCommand`. `performed_by`, `actor_id`, and similar request fields are ignored. The test pins that.
- The timeline's `permissions` block is presentation data, not a second authorization gate.
- `batch` and `resolve` use the shared directory parser, so invalid ids, dates, pagination, or date+month combinations fail before the DB. Do not duplicate that validation in the page.
- `employees-with-profiles` (root payroll route) is a separate directory projection; it shares the same `salary-profile-directory` module but has its own query shape.
- The operator-guide status banner says the Salary Profiles PR was open. The current tree contains these routes, the command module, and the schema migration. Treat the banner as historical; verify any deployment claim separately.

## Existing proof

The three route suites mock the directory/command modules and permission gate.
They pin permission selection, actor identity, response DTOs, `409` mapping, malformed input, session performer rejection, session-derived timeline permissions, batch/date conflicts, and 404s.
They do not prove the salary timeline SQL or a real payroll-use lock.

## Related context

- [Salary command core](../../../../../../../src/lib/salary-profile-commands/index.ts) and [directory](../../../../../../../src/lib/salary-profile-directory.ts).
- [Salary Profiles specification](../../../../../../../docs/app/payroll/salary-profiles-spec.md).
- [ADR-0036](../../../../../../../docs/adr/0036-effective-dated-salary-revisions.md).
