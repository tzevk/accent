# src/app/employees

**Scope:** the employee hub entry route, its pass-through layout, attendance, leave review, and role-permission pages.

## Purpose

The employee area covers the directory, monthly attendance editing, leave approval, and role permission maintenance. Each page owns its own data fetch and permission gate.

## Entry points

| Path                                                      | Role                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/employees/page.jsx)     | Renders [EmployeeHub](../../../../../src/components/EmployeeHub.tsx); the component owns the directory, editor, salary panel, and its `employees:read` guard. |
| [layout.jsx](../../../../../src/app/employees/layout.jsx) | Pass-through layout.                                                                                                                                          |
| [attendance/](attendance/README.md)                       | Monthly attendance grid, punch evidence, bulk marking, CSV.                                                                                                   |
| [leaves/](leaves/README.md)                               | HR review of employee leave applications.                                                                                                                     |
| [role-permissions/](role-permissions/README.md)           | Role-level permission editor.                                                                                                                                 |

## Boundaries and decisions

- The layout adds no chrome and performs no redirect. The root layout supplies the shell; `proxy.ts` supplies the session gate.
- The index is a thin composition: filtering, editing, and salary display live in `EmployeeHub`, not in the route file.
- Attendance and leave use different permission resources: `employees:read` for the grid, both `leaves:approve` and `leaves:read` for review, and `leaves:update` for `/employees/leaves/allowances`.
- The sidebar links `/employees`, `/employees/attendance`, `/employees/leaves`, and `/employees/role-permissions` directly; see [Sidebar.jsx](../../../../../src/components/Sidebar.jsx).

## Related context

- [Root shell](../shell.md), [dashboard](../dashboard/README.md), [API boundary](../api/README.md).
- [GLOSSARY.md](../../../../../GLOSSARY.md) for employee, attendance, and leave vocabulary.
