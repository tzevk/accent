# src/app/employees/role-permissions

**Scope:** the role-level permission editor at `/employees/role-permissions`.

## Purpose

List roles and edit the flat permission set every user with that role inherits.

## Entry points

| File                                                                      | Role                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/employees/role-permissions/page.tsx) | Settings-gated role table, search, permission dialog, post-save cache patch. |

## Boundaries and decisions

- Read requires `settings:read` (or super-admin); update requires `settings:update` (or super-admin). The page never uses `AccessGuard`; it renders its own loading, denial, and error states.
- Roles come from `GET /api/roles-master`; a save sends `{ id, permissions }` to `PUT /api/roles-master`.
- After a successful save the page patches the `roles-master` query cache with the returned permission array, so the table updates without a refetch.
- The `super_admin` role is shown as “Bypasses permissions” / “No effect” and has no Edit control. Super-admin users bypass role permissions regardless of this table.
- Role permissions are additive with user-specific permissions; the page states that rule and delegates the actual permission checklist to `src/components/permissions/RolePermissionDialog.jsx`.

## Workarounds and traps

- `permissionCount` accepts an array, a JSON string, or a comma-separated string, because historical role rows use all three shapes.
- The Edit button is disabled without `settings:update`; the dialog still receives the save callback, so the server must enforce the same rule.
- Search is client-side over role name, code, and department.
- There is no test file in this folder.

## Related context

- [Employees](../README.md), [dashboard](../../dashboard/README.md), [permission system explanation](../../../../../../docs/explanations/RBAC_PERMISSIONS_SYSTEM.md).
