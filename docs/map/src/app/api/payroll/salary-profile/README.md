# src/app/api/payroll/salary-profile/

**Scope:** the Salary Profiles command surface and its payroll-authorized read projections: one employee's timeline, a batch directory, and one period resolution.

These routes are the HTTP boundary over `src/lib/salary-profile-commands/` and `src/lib/salary-profile-directory.ts`. They do not calculate pay or choose agreements themselves.

## Entry points

| File                                                                                                         | Contract                                                                |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| [route.ts](../../../../../../../src/app/api/payroll/salary-profile/route.ts)                                 | `POST` refuses legacy writes; `GET` one employee's read-only timeline.  |
| [agreements/route.ts](../../../../../../../src/app/api/payroll/salary-profile/agreements/route.ts)           | `GET` Payroll Agreements; `POST` copy/review commands (#501).           |
| [agreements/route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/agreements/route.test.ts) | Payroll read/update gates, session actor, validation, refusal mapping.  |
| [route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/route.test.ts)                       | Permission mapping, actor, DTOs, conflict status, timeline permissions. |
| [batch/route.js](../../../../../../../src/app/api/payroll/salary-profile/batch/route.js)                     | Requested-period batch read.                                            |
| [batch/route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/batch/route.test.ts)           | Payroll-only access and query rejection before DB.                      |
| [resolve/route.ts](../../../../../../../src/app/api/payroll/salary-profile/resolve/route.ts)                 | One employee's period resolution.                                       |
| [resolve/route.test.ts](../../../../../../../src/app/api/payroll/salary-profile/resolve/route.test.ts)       | Payroll-only access, required id, 404, date/month conflict.             |

The workspace pages live under `src/app/admin/payroll/salary-profiles/`.

## Commands (`POST /salary-profile`) — previous profiles are read-only

Issue #501 makes `employee_salary_profile` read-only. Authorized legacy operations now return `409` with code `legacy_salary_profile_read_only` and open no transaction; new terms go through the agreements route below.

- Malformed JSON or an unknown operation returns `400` before authorization.
- `cancel` requires `payroll:delete`; the other operations require `payroll:update`. A missing or invalid session user id returns `401`.
- The `runSalaryCommand` core and its dated-revision rules stay in place for other callers; this HTTP write path no longer reaches them.

## Payroll Agreements (`/salary-profile/agreements`)

- `GET` requires `payroll:read`, returns the Employee's agreements and `canUpdate` for the panel. An unknown Employee maps the domain `404`.
- `POST` requires `payroll:update` and a valid session actor id, then runs `runPayrollAgreementCommand` in `withTransaction(..., { isolation: SALARY_WRITE_ISOLATION })`.
- Body is the strict command schema from `src/server/payroll-agreements`: `copy` (repeatable, copies only missing previous profiles as unreviewed) or `review` (explicit terms, target version, dates). Domain refusals map their own status and message; unexpected failures return a generic `500`.

## Timeline (`GET /salary-profile`)

Query: required positive `employee_id`; optional `date` and `month`.

- `payroll:read` is the only gate.
- The route passes `{ update: false, delete: false }` to the reader, so the timeline is read-only even for a caller who could otherwise update. Payroll Agreement write availability comes from the agreements route.
- `withDb` supplies the connection; `readSalaryTimeline` returns the employee identity, server date, as-of date, month, timeline version, permissions, use state, basis, leave usage, agreement list, current selection, and legacy current state.
- A missing employee returns `404`.
- A date and month conflict is rejected by the reader.

## Batch and resolve reads

Both require `payroll:read` only. An employees-only caller is denied.

- **Batch:** `ids` is an optional comma-separated integer list; omit it for employees with any active agreement. `date` or `month` selects the period; supplying both is `400`. `full=1` returns the full normalized profile instead of the lightweight subset.
- Each requested live employee gets an explicit `selected` / `unavailable` / `ambiguous` entry. A missing or future-only agreement is never replaced by the newest row.
- `missing_ids` reports ids that did not resolve to an employee.
- **Resolve:** `employee_id` is required. `date` or `month` selects the period. The response includes the covering source-qualified agreement, classification, disclosed CTC, use state, and timeline version.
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

The route suites mock the directory/command modules and permission gate.
They pin permission selection, actor identity, read-only legacy refusal, agreements copy/review mapping, malformed input, session performer rejection, timeline permissions, batch/date conflicts, and 404s.
They do not prove the salary timeline SQL, a real payroll-use lock, or the Payroll Agreements copy/review SQL.

## Related context

- [Salary command core](../../../../../../../src/lib/salary-profile-commands/index.ts) and [directory](../../../../../../../src/lib/salary-profile-directory.ts).
- [Salary Profiles specification](../../../../../../../docs/app/payroll/salary-profiles-spec.md).
- [ADR-0036](../../../../../../../docs/adr/0036-effective-dated-salary-revisions.md).
