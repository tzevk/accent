# src/app/api/payroll/schedules/

**Scope:** CRUD for effective-dated payroll component rates and the "current values" calculator.

These are the canonical rates for allowances, PF/ESIC/PT/MLWF, insurance, bonus, incentive, and TDS. DA has a same-table facade in [da-schedule](../da-schedule/README.md).

## Entry points

| File                                                                                              | Contract                                                            |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/schedules/route.js)                           | `GET`, `POST`, `PUT`, `DELETE` over `payroll_schedules`.            |
| [route.test.ts](../../../../../../../src/app/api/payroll/schedules/route.test.ts)                 | Payroll-only permission, audit timing, failure survival, not-found. |
| [current/route.js](../../../../../../../src/app/api/payroll/schedules/current/route.js)           | Resolve active components for a date and gross salary.              |
| [current/route.test.ts](../../../../../../../src/app/api/payroll/schedules/current/route.test.ts) | Payroll-only permission and denial of employees/settings callers.   |

Permissions: `payroll:read` / `:create` / `:update` / `:delete`.
A settings-only caller is denied; these are payroll data, not settings.

## Schedule CRUD

- `GET` filters `component_type` and, when `active_only=true`, requires `is_active = 1` and an effective window covering the requested date.
- `POST` requires `component_type`, `value_type`, `value`, and `effective_from`. It inserts inside a transaction.
- `PUT` requires `id`, reads the row before the write, and uses `COALESCE` for supplied fields. `effective_to` is assigned directly (so a deliberate null clears it); `min_salary`, `max_salary`, and `remarks` are assigned directly.
- A `PUT` that matches no row rolls back and returns `404`.
- `DELETE` reads the row before deleting; a missing row is `404`.
- Every accepted write appends a `component_rate` audit entry after `commit()` and before `end()`. An audit failure does not roll back the rate.
- This route does not deactivate sibling rates. Multiple active rows can coexist; the "first most recent" rule belongs to the reader.

## Current values

- `GET ?date=YYYY-MM-DD&gross=N` reads all active rows effective on the date.
- `pt` is slab-based: a row applies when `gross >= min_salary && gross <= max_salary`.
- Other components take the first active row in `ORDER BY component_type, effective_from DESC`.
- A percentage row contributes `Math.round(gross * value / 100)`; a fixed row contributes its value.
- An empty result is `200` with an empty `components` object.
- The response includes `date`, `gross_salary`, and `components`.

## Workarounds and traps

- This folder uses `db.query(...)` and `db.end()`, not the pooled `execute()`/`release()` pattern. The audit writer still uses `db.execute()`. Tests mock both methods.
- `POST` uses `value === undefined` as its only missing-value check, so `0` is accepted.
- `PUT`'s `COALESCE(?, value)` treats `null` as "keep"; the route cannot clear `value_type`, `value`, `effective_from`, or `is_active` through this endpoint.
- `PUT` binds `effective_to`, `min_salary`, `max_salary`, and `remarks` directly. `db.query` turns an omitted field into `NULL`, so omitting one clears it; the test mock does not inspect bindings.
- `current` uses `parseFloat` and native rounding. The payroll calculator and money library own actual pay math; this endpoint is a rate lookup, not a payslip calculation.
- `current` does not filter `component_type`; it returns every active component. The caller decides what to use.
- The route tests assert SQL shape and permission branches with mocks; they do not prove slab selection against real rows.

## Existing proof

[route.test.ts](../../../../../../../src/app/api/payroll/schedules/route.test.ts) pins the payroll resource, audit-after-commit ordering, audit failure survival, `404` on a missing update, and delete audit.
[current/route.test.ts](../../../../../../../src/app/api/payroll/schedules/current/route.test.ts) pins payroll-only access.
No test covers the percentage/slab arithmetic with real rows.

## Related context

- [DA schedule](../da-schedule/README.md) writes the same table for `component_type='da'`.
- [Payroll operator guide](../../../../../../../docs/app/payroll/operator-guide.md) explains the rate screen.
- [ADR-0001](../../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md) explains the canonical/legacy DA split.
