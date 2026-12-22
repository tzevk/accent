# src/app/masters/users/[id]/permissions

**Scope:** the per-user permission editor, the read-only inherited-role summary, the role-permission dialog integration, the permissions layout, and the panel tests. The account list that links here is covered by [users](../../README.md).

## Purpose

Edit one user's direct grants without losing grants owned by other tools.
The editor combines three permission layers:

1. Module-level actions, stored as flat `resource:action` keys and a nested module tree.
2. Section and field visibility, stored as `hidden`, `view`, or `edit`.
3. Project scope for each granted action on existing projects.

Role permissions are a fourth, inherited layer.
They are additive and read-only here.

## Entry points

| File                                                                                                                        | Responsibility                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../../../src/app/masters/users/[id]/permissions/page.jsx)                                         | Loads the user, edits module and field permissions, saves the grant patch, and opens the role dialog. |
| [RolePermissionPanel.tsx](../../../../../../../../src/app/masters/users/[id]/permissions/RolePermissionPanel.tsx)           | Read-only summary of permissions inherited from the user's role.                                      |
| [RolePermissionPanel.test.tsx](../../../../../../../../src/app/masters/users/[id]/permissions/RolePermissionPanel.test.tsx) | Component tests for granted groups, empty roles, super-admin warnings, and the manage action.         |
| [layout.jsx](../../../../../../../../src/app/masters/users/[id]/permissions/layout.jsx)                                     | Page metadata and pass-through layout.                                                                |

The page is a custom client workspace, not an `AccessGuard` page.
It reads `useSessionRBAC`; `users:read` controls viewing and `users:update` controls saving.
A super administrator bypasses both checks.
The role editor additionally requires `settings:update`.
A denied viewer sees an in-page access-denied panel.

## Loaded data

The primary query is `GET /api/users/:id` under the key `user-permissions`.
The response must contain `data`, or the page shows a load-error panel.
An optional `GET /api/employees/:id` supplies the display name in the header.
The query is disabled when the viewer lacks `users:read`.
The page then parses `permissions` and `field_permissions` with `parseUserGrantSnapshot`.
It keeps the exact nullable persisted values for the save's `before` snapshot.

The left module list and the field catalogue come from `MODULE_FIELDS` in the page.
`MODULE_FIELDS.projects` is the shared project definition from [permission-config.ts](../../../../../../../../src/lib/project-rights/permission-config.ts).
Other modules are page-local definitions grouped as Main Modules, Masters, Financial Documents, and Admin.

## Permission model and defaults

- Module actions come from `getModulePerms`.
  The default set is read, create, update, delete, export, and import, plus module specials.
  Leads add assign and convert; proposals add convert and approve; projects add assign, close, and reopen; activities add assign.
  Leaves are overridden to read, create, update, delete, and approve only. Update manages leave allowances.
- A module checkbox controls whether the module is enabled.
  Enabling a module grants read, enables all sections, and sets their fields to `view`.
  Disabling revokes every action, disables every section, and hides every field.
- Section checkboxes control field visibility.
  Enabling a section sets its fields to `view`; disabling sets them to `hidden`.
  Per-field buttons choose `hidden`, `view`, or `edit`.
- Saved fields default to their stored value.
  Without a stored value, signature fields `prepared_by`, `checked_by`, `approved_by`, and `client_approval` default to `edit`.
  Other sensitive fields default to `hidden`; remaining fields default to `view`.
  The signature default prevents an unsaved field from silently locking signing.
- The loader accepts both the nested `field_permissions.modules` shape and the legacy flat shape.
  Direct flat grants still contribute to a module, even when a nested entry exists.
  A disabled nested module contributes no CRUD grants.
  A flat-granted module can still be enabled from those direct grants.
- Role grants never appear as editable user grants.
  The role panel lists only granted role actions and explains that they cannot be removed here.

## Project scope

Only the Projects module has per-action scope.
The scoped actions are read, update, assign, close, delete, and reopen.
The choices are `led`, `assigned`, and `all`.
A granted action with no saved scope is displayed as `led`.
The payload writes that default explicitly because the server also fails closed to `led`.
A missing scope is not treated as unrestricted access.

## Save contract

The Save button is disabled without `users:update`, while saving, or when no change exists.
Changes are detected by comparing the editor state with the loaded baseline.
The save helper also compares per-module fingerprints, so an untouched pre-enabled module is not treated as edited.

The save request is:

```text
PUT /api/users
{ id, permission_edit: { before, after } }
```

`before` retains the exact nullable persisted `permissions` and `field_permissions` values.
`after` contains the flat permission array and the nested `field_permissions` tree.
Only modules whose editor state changed are rewritten.
Unedited modules, unknown sibling keys, and custom sections or fields survive the save.
Flat grants are added or removed only when an action's effective grant changes.
This prevents a nested-only grant from being projected into the flat array.

The response must include the persisted `permissions` array and a `field_permissions` object.
The response is treated as authoritative; the page does not substitute the payload it just sent.
The page updates the query cache and the local user state from the response.
A failed or incomplete response keeps the draft so the user can retry.
A success clears the dirty flag and shows an inline success message.

The role dialog is separate from this save.
Its Save action sends `PUT /api/roles-master` with `{ id: role_id, permissions }`.
That change applies to every user with the role.
The page updates its cached `role_permissions` and closes the dialog on success.
An error stays in the dialog.

`handleCancel` returns to `/masters/users`.
It asks for confirmation when unsaved changes exist.

## Tests and boundaries

[RolePermissionPanel.test.tsx](../../../../../../../../src/app/masters/users/[id]/permissions/RolePermissionPanel.test.tsx) renders the real panel with realistic permission arrays.
It covers granted group labels, an empty role, the super-admin-role warning, and the manage callback.
It does not cover the full editor or its save contract.
The account-list tests in [page.test.tsx](../../../../../../../../src/app/masters/users/page.test.tsx) cover the surrounding account flows.

Read the merge helpers before changing the save shape:
[user-permission-editor.ts](../../../../../../../../src/lib/user-permission-editor.ts), [role-permissions.ts](../../../../../../../../src/lib/role-permissions.ts), and [permission-config.ts](../../../../../../../../src/lib/project-rights/permission-config.ts).
The role dialog is [RolePermissionDialog.tsx](../../../../../../../../src/components/permissions/RolePermissionDialog.tsx).

## Related context

- [User accounts](../../README.md), [master routes](../../../README.md), [app boundary](../../../../README.md), [shell](../../../../shell.md).
- [API handlers](../../../../api/README.md), [authentication and security](../../../../../../../../CODING_STANDARDS.md#authentication-and-security).
- The role list page outside this subtree is [masters/roles](../../../../../../../../src/app/masters/roles/page.jsx); it edits `/api/roles`, while this editor updates `/api/roles-master`.
