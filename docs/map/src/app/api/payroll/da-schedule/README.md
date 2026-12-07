# src/app/api/payroll/da-schedule/

**Scope:** the DA facade over canonical Component Rates and the current-DA lookup.

DA is one `component_type='da'` row in `payroll_schedules`, not the legacy `da_schedule` table ([ADR-0001](../../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md)).

## Entry points

| File                                                                                                | Contract                                                                         |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/da-schedule/route.js)                           | `GET` list, `POST` create, `PUT` edit, `DELETE` remove DA rows.                  |
| [route.test.ts](../../../../../../../src/app/api/payroll/da-schedule/route.test.ts)                 | Canonical-table reads/writes, sibling deactivation, audit, and permission tests. |
| [current/route.js](../../../../../../../src/app/api/payroll/da-schedule/current/route.js)           | Effective DA on a date.                                                          |
| [current/route.test.ts](../../../../../../../src/app/api/payroll/da-schedule/current/route.test.ts) | Payroll-only permission and response contract.                                   |

All methods require `payroll:read` / `:create` / `:update` / `:delete`.
The current route was once unguarded; the test keeps it payroll-only.

## Schedule CRUD

- `GET` selects `payroll_schedules` rows where `component_type = 'da'`, aliases `value` to `da_amount`, and orders by `effective_from DESC`.
- `POST` requires `da_amount` and `effective_from`. When `is_active`, it first deactivates every other DA row, then inserts a fixed DA row. Both steps are one transaction, so a failure cannot leave DA with no active rate.
- `PUT` requires `id`. When `is_active`, it deactivates sibling DA rows, reads the prior row, updates only DA rows, and commits.
- `PUT` uses `COALESCE` for `value`, `effective_from`, and `is_active`; `effective_to` and `remarks` are assigned directly. Those direct bindings use `execute`, which rejects an omitted `undefined`; send explicit values or null.
- `DELETE` reads the prior row before deleting only a DA row.
- Accepted writes audit as `component_rate` after the transaction commits. The audit is best effort; the DA rate survives an audit failure.
- A `PUT`/`DELETE` that matches no row still returns success, but writes no audit entry. The route reports success for an id it never changed.

## Current DA

- `GET ?date=YYYY-MM-DD` defaults to today.
- It calls `findEffectiveDAOn(db, date)`, the same lookup the calculator, listing, PDF, and export use.
- No active row returns `da_amount: 0` with the requested date and a message.
- A percentage-valued DA reports `da_amount: 0` and returns `value_type: 'percentage'`; it is not converted into rupees.
- A fixed row returns `Number(value)`.
- The endpoint never falls back to `da_schedule`.

## Workarounds and traps

- `POST` rejects a missing or falsy `da_amount`, so `0` cannot be created through this facade. Use a value if zero DA must be explicit.
- DA edits deactivate siblings, unlike the generic [schedules](../schedules/README.md) route. That is deliberate: only one DA rate is active.
- `next`-style previews do not exist here. The list is the source of truth.
- The facade and the generic schedules route write the same table with different update semantics. Do not mix them in one client workflow without checking the active-row result.
- Audit attribution comes from `authResult.user?.id`; if the gate returns no user, the audit is skipped but the rate is stored.

## Existing proof

[route.test.ts](../../../../../../../src/app/api/payroll/da-schedule/route.test.ts) pins the canonical table, no legacy-table SQL, sibling deactivation, audit values, audit failure survival, and matching-row gating.
[current/route.test.ts](../../../../../../../src/app/api/payroll/da-schedule/current/route.test.ts) pins payroll-only access.
No test covers the real effective-window query or a percentage row.

## Related context

- [Schedules guide](../schedules/README.md) owns the generic component-rate CRUD.
- [Payroll README](../README.md) and [ADR-0009](../../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md) explain how DA re-splits a snapshot.
