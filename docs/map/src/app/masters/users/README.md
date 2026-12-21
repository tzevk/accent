# src/app/masters/users

**Scope:** the user-account list, its create/edit/reset/access-repair flows, the users layout, and the colocated page tests. The per-user permission editor is a separate guide at [users/[id]/permissions]([id]/permissions/README.md).

## Purpose

Maintain login accounts linked to either an employee or a vendor.
The list owns account status, credentials, role assignment, and the entry point to per-user permissions.
Account ownership and permission grants are separate concerns.
Changing access or role does not change the linked employee or vendor.

## Entry points

| File                                                                   | Responsibility                                                                            |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/masters/users/page.jsx)           | Users tab, audit placeholder, account actions, and create/edit/repair dialogs.            |
| [page.test.tsx](../../../../../../src/app/masters/users/page.test.tsx) | Component tests for account restore, disable, deep links, repair, errors, and pagination. |
| [layout.jsx](../../../../../../src/app/masters/users/layout.jsx)       | Page metadata and pass-through layout.                                                    |
| [[id]/permissions/]([id]/permissions/README.md)                        | Permission editor, role summary, and role-permission dialog.                              |

## Page flow

The page does not use `AccessGuard`.
It reads `useSessionRBAC`, waits for the session, and checks `users:read` through `can`.
A separate 500 ms timer holds the page loading state before the account UI renders.
`checkPermission` already grants every permission to a super administrator.
A user without `users:read` gets an in-page access-denied panel.

The Users tab loads accounts from `/api/users/list` with `page` and `limit: 1000`.
`pagination.total` is a page count, not a row count; the loop continues through every page.
Employee and vendor lists load separately from `/api/employees/list?limit=1000` and `/api/vendors`.
An account-read failure is reported separately from auxiliary candidate failures.
A failed auxiliary read leaves accounts visible and disables Create User.
The test suite owns this distinction.

Search and status filtering are client-side.
The summary cards count all loaded accounts, including inactive ones.
The `?account=<id>` query parameter scrolls to and focuses the matching row.
It does not open an editor or mutate anything.
The employee hub uses this link to reveal a linked account.

## Account actions

- **Create.** The active dialog is `SelectEmployeeModal`.
  It offers employees without an account and vendors without an account.
  An employee with `linked_user_id` is excluded even when no account page contains it.
  The dialog creates an employee or vendor account with `POST /api/users`, an empty permission list, and the selected owner.
  The server locks the Employee or Vendor row and refuses a second live account for the same owner with 409.
  Success redirects to `/masters/users/<id>/permissions`.
  The `CreateUserModal` function is still in the file but is not rendered.
- **Edit.** `EditUserModal` sends `PUT /api/users` with `id`, username, email, full name, status, department, and `role_id`.
  The dialog states that ownership cannot be changed during an edit.
- **Reset password.** `ResetPasswordModal` posts `{ user_id, new_password }` to `/api/users/reset-password`.
  The page requires at least six characters and a matching confirmation.
- **Access.** The lock button sends `PUT /api/users` with `status` and the matching `is_active` value.
  Restore sets `active` and `1`; disable sets `inactive` and `0`.
  The linked employee stays unchanged.
- **Repair employee link.** The button appears only for a super administrator with `users:update`.
  It also requires an inactive account with `is_active` equal to `0`.
  The dialog requires a reason and posts to `/api/users/<id>/employee-link-repair`.
  An empty employee selection unlinks the account.
  A conflict keeps the dialog open and shows the server message.

The Audit Log tab is a placeholder.
It renders a dashed empty state and no history table.

## Permission boundaries

Page visibility uses `users:read`.
Create calls need `users:create`; edit, access changes, reset password, and repair need `users:update`.
The handlers call `ensurePermission` for every method.
They also use `canModifyTargetUser` so a non-super-admin cannot change a super-admin or an equal-or-higher role.
The page checks only visibility, not each row's target hierarchy.
A visible button can still receive a `403`.

## Test contract

[page.test.tsx](../../../../../../src/app/masters/users/page.test.tsx) mocks `next/navigation`, the Navbar, the loading spinner, the API client, and session RBAC.
Its `renderUserMasterPage` helper flushes the page's initial loading gate with fake timers, then restores real timers for interaction.
The suite proves these visible behaviours:

- A linked employee name and code still render when the employee list omits the row.
- Restore and disable send the expected `status` and `is_active` pair.
- The `?account=` deep link reveals the row without opening a dialog.
- Repair appears only for a super administrator and submits the stated reason.
- A repair conflict stays in the dialog and keeps the account visible.
- Escape closes the repair dialog and restores focus to its trigger.
- Auxiliary read failures show alerts and disable Create User.
- An account-read failure does not render the empty-account message.
- Pagination uses `pagination.total` as the page count.
- Employees with `linked_user_id` do not appear as create candidates.

Use these tests as behavioural proof, not as evidence of a current run.

## Related context

- [Master routes](../README.md), [permission editor]([id]/permissions/README.md), [app boundary](../../README.md), [shell](../../shell.md).
- [API handlers](../../api/README.md), [authentication and security](../../../../../../CODING_STANDARDS.md#authentication-and-security).
- The employee form links here through `/masters/users?account=<id>`; see [EmployeeFields](../../../../../../src/components/employees/EmployeeFields.tsx).
- Role-list and permission APIs sit behind [roles master](../../../../../../src/app/masters/roles/page.jsx) and the permission editor.
