# src/app/projects/[id]/cost-budgets

**Scope:** the server-gated project cost-budget page and its client register.

## Purpose

Record, submit, approve, inspect, and withdraw Project cost budgets. A cost budget is a separate record, not a project field. It is compared with Incurred Project Cost only when the project, currency, `project_incurred_cost` scope, and period match.

## Entry points

- [page.tsx](../../../../../../../src/app/projects/%5Bid%5D/cost-budgets/page.tsx) is the server component. It resolves auth, permission, project, month, and currency before rendering.
- [project-cost-budgets.tsx](../../../../../../../src/app/projects/%5Bid%5D/cost-budgets/project-cost-budgets.tsx) is the client register, form, command dialog, and history.
- [Project detail](../README.md) links here from `other_expenses:read`; the page repeats the check.
- API handlers live under `src/app/api/admin/cost-budgets/` and are owned outside this subtree.

## Server gate

1. `getServerAuth()` redirects unauthenticated users to `/signin`.
2. Missing `other_expenses:read` renders a "Cost budget access required" page instead of the register.
3. A non-positive or unsafe project id is `notFound()`.
4. The project lookup requires `isDelete = 0` and selects code plus `COALESCE(project_title, name)`.
5. `month` must match `YYYY-MM` or defaults to the current UTC month. `currency` must be three uppercase letters or defaults to `INR`.
6. `canManage` is `other_expenses:update`; `canApprove` is `other_expenses:approve`.

The page passes the month and currency to the client as defaults for new records. It does not filter the existing budget list by them.

## Client behaviour

The client uses TanStack Query.

- The budget list is `/api/admin/cost-budgets?project_id=<id>`. The query key is `['cost-budgets', projectId]`.
- Expanding History requests `/api/admin/cost-budgets/<budget-id>` and reads its journal.
- Recording posts to `/api/admin/cost-budgets` with `project_id`.
- Submit, approve, and withdraw post to `/api/admin/cost-budgets/<id>/commands` with `expected_version`.
- Every successful mutation invalidates the `expenditure`, `cost-budgets`, and `cost-budget-detail` query families.

The register shows state, version, period, scope, approval evidence, basis note, and a History journal line per command. State labels are `draft`, `submitted`, `approved`, `superseded`, and `withdrawn`. Scope labels distinguish a project cost budget from commercial value context.

## Commands and permissions

| Action   | Shown when                                                          | Payload                                                                   |
| -------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Record   | `canManage`                                                         | Currency, amount, scope, period start/end, basis note; amount may be null |
| Submit   | `canManage` and state `draft`                                       | `command: 'submit'`, `expected_version`                                   |
| Approve  | `canApprove` and state `submitted`                                  | Evidence reference and reason                                             |
| Withdraw | `canManage` for `draft`/`submitted`, or `canApprove` for `approved` | Reason and optional evidence                                              |

Recording creates a draft; it does not approve anything. Approval is refused without evidence on the server. A withdrawal of an approved budget removes the comparison basis, so it needs approval authority. The dialog states the version being acted on; a stale version is refused.

## Traps

- The period end defaults to the last day of the selected month using UTC month arithmetic. A user in a timezone west or east of UTC can see a different local calendar day for the boundary; the value is still a date-only string.
- `month` and `currency` are validated by shape, not by matching the project or an existing budget. New records start with the context; list rows are not filtered to it.
- A blank amount is submitted as `null`, not zero. Do not change it to zero to satisfy the form.
- There is no edit control for a stored draft. The command API supports `update`, but this page exposes record, submit, approve, withdraw, and history only.
- The approved state is readable but a `canManage`-only user cannot withdraw it; the UI explains that approval access is required.
- A command failure after the dialog closes is rendered above the list with a "Refresh budgets" instruction. Refresh is the recovery path.
- The page is project-owned administration, not part of Company Monthly Cost. The report links here for the selected project.

## Related context

- [ADR-0019: approved cost budgets](../../../../../../adr/0019-approved-cost-budgets.md), [ADR-0026: version-matched expenditure export](../../../../../../adr/0026-version-matched-expenditure-excel-export.md).
- [Project detail](../README.md), [project routes](../../README.md), and [repository map](../../../../../README.md).
- Company expenditure implementation: `docs/app/reports/company-expenditure-implementation.md`.
