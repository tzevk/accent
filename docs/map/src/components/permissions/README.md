# src/components/permissions

**Scope:** the role permission editor dialog used by role-permission and user-permission pages.

## Entry points

| File                                                                                                     | Role                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [RolePermissionDialog.tsx](../../../../../src/components/permissions/RolePermissionDialog.tsx)           | Modal editor over a role's permission keys. Props: `open`, `roleName`, `initialPermissions`, `saving`, `error`, `onCloseAction`, `onSaveAction`. |
| [RolePermissionDialog.test.tsx](../../../../../src/components/permissions/RolePermissionDialog.test.tsx) | Starts from stored permissions, saves the edited set, traps Tab, filters resources, closes without saving.                                       |

## Boundaries and decisions

- The dialog is controlled. It does not fetch or save; the page passes the role payload and receives the serialized permission array.
- `initialPermissions` are parsed with `parseRolePermissions` and grouped by `getRolePermissionGroups`. Toggling uses `toggleRolePermission`, and save uses `serializeRolePermissions`.
- Permission keys follow the shared `resource:action` vocabulary in [src/lib/role-permissions.ts](../../../../../src/lib/role-permissions.ts). Do not invent keys in this dialog.
- Search matches group label, resource, action key, and action label. It filters the visible groups but never changes the draft.
- While `saving`, Escape and backdrop close are blocked and the action buttons are disabled. The close button and Cancel are also disabled.
- Focus enters the search field on open, Tab wraps inside the dialog, and focus returns to the previously active element on close.

## Workarounds and traps

- The keydown listener lives on `document`, not the panel, so Tab trapping also works when focus escaped the dialog. `saving` and `onCloseAction` are read through refs so the effect does not re-run on each parent render.
- The initial draft resets only when `open` changes or `initialPermissions` changes. A parent that rebuilds the array on every render will wipe edits; memoize it.
- The dialog overlays at `z-[60]`, above the shared modal's `z-50`. Keep that ordering if either layer changes.
- The test clicks `Projects: View` and expects `['leads:read', 'projects:read']`. That assumes the grouping order and key format; update the test if the canonical vocabulary changes.

## Related context

- Pages: [src/app/employees/role-permissions/page.tsx](../../../../../src/app/employees/role-permissions/page.tsx) and [src/app/masters/users/[id]/permissions/page.jsx](../../../../../src/app/masters/users/[id]/permissions/page.jsx).
- Canonical permission helpers: [src/lib/role-permissions.ts](../../../../../src/lib/role-permissions.ts).
- Admin shell gate: [ADR-0022](../../../../adr/0022-admin-shell-permission-gate.md).
- [Components root](../README.md).
