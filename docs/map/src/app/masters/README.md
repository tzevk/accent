# src/app/masters

**Scope:** master-data maintenance pages for account heads, activity hierarchies, banks, categories, deliverables, descriptions, document types, holidays, roles, software, and the user/permission subtree. HTTP handlers live under [API handlers](../api/README.md). The user area has its own guide at [users](users/README.md).

## Purpose

These routes maintain the shared lists that other screens consume as dropdowns, lookups, and assignment choices.
A change here can alter cash vouchers, petty cash, payment issues, attendance, proposals, and project documents.
Most pages are client-side editors over a single master API.
The user and permission pages are larger custom workspaces, not simple resource lists.

## Entry points

| File                                                                                              | Responsibility                                                              |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [account-heads/page.jsx](../../../../../src/app/masters/account-heads/page.jsx)                   | Account-head list and add/edit tab. The API feeds cash-voucher line items.  |
| [accounts/account-heads/page.jsx](../../../../../src/app/masters/accounts/account-heads/page.jsx) | Separate account-head list with a modal form. The sidebar links this route. |
| [accounts/descriptions/page.jsx](../../../../../src/app/masters/accounts/descriptions/page.jsx)   | Redirect to `/masters/descriptions`.                                        |
| [activities/page.jsx](../../../../../src/app/masters/activities/page.jsx)                         | Three-panel discipline, activity, and sub-activity maintenance.             |
| [banks/page.jsx](../../../../../src/app/masters/banks/page.jsx)                                   | Bank master with routing and compliance identifiers.                        |
| [categories/page.jsx](../../../../../src/app/masters/categories/page.jsx)                         | Expense category master.                                                    |
| [deliverable-categories/page.tsx](../../../../../src/app/masters/deliverable-categories/page.tsx) | Deliverable category list and modal form.                                   |
| [deliverables/page.tsx](../../../../../src/app/masters/deliverables/page.tsx)                     | Deliverable name list and modal form.                                       |
| [descriptions/page.jsx](../../../../../src/app/masters/descriptions/page.jsx)                     | Description master for cash-voucher line items.                             |
| [documents/page.jsx](../../../../../src/app/masters/documents/page.jsx)                           | Document-type catalogue with a master/detail layout.                        |
| [holidays/page.jsx](../../../../../src/app/masters/holidays/page.jsx)                             | Holiday calendar and list for a selected year.                              |
| [roles/page.jsx](../../../../../src/app/masters/roles/page.jsx)                                   | Role list and role permission editor over a fixed permission catalogue.     |
| [software/page.jsx](../../../../../src/app/masters/software/page.jsx)                             | Three-panel category, software, and version maintenance.                    |
| [layout.jsx](../../../../../src/app/masters/layout.jsx)                                           | Pass-through layout.                                                        |
| [users/](users/README.md)                                                                         | User accounts and the per-user permission editor.                           |

## Access boundaries

All page files are client components.
`AccessGuard` waits for the session, allows super administrators, and otherwise checks one mapped RBAC permission.
Its `fallback={null}` form hides the page instead of showing the access-denied panel.
Page guards are visibility checks only. Each API handler authorizes the request again, and the handler permission is authoritative.

Several pages use a resource that differs from the server route permission.
This table records the current mismatch, not an intended policy.

| Page                                        | Page guard                | Server authorization                                                                                   |
| ------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `account-heads`                             | `companies:read`          | `accounts` CRUD on `/api/masters/account-heads`                                                        |
| `accounts/account-heads`                    | `activities:read`         | `accounts` CRUD on the same endpoint                                                                   |
| `banks`                                     | `companies:read`          | `accounts` CRUD on `/api/masters/banks`                                                                |
| `categories`                                | `companies:read`          | `settings` read, update, update, delete on `/api/masters/categories`                                   |
| `descriptions`                              | `companies:read`          | `settings` read, update, update, delete on `/api/masters/descriptions`                                 |
| `activities`                                | `activities:read`         | `settings` CRUD on `/api/activity-master`, `/api/activities`, and `/api/activity-master/subactivities` |
| `software`                                  | `software:read`           | `settings` CRUD on `/api/software-master`, `/api/software`, and `/api/software-versions`               |
| `documents`                                 | none                      | `settings` on `/api/document-master`                                                                   |
| `holidays`                                  | none                      | `employees` CRUD on `/api/masters/holidays`                                                            |
| `roles`                                     | none                      | `settings` on `/api/roles`                                                                             |
| `deliverables` and `deliverable-categories` | `deliverables:read`       | `deliverables` CRUD                                                                                    |
| `users`                                     | custom `users:read` check | `users` CRUD on `/api/users` and `/api/users/list`                                                     |

Use the setting that matches the server route when changing authorization.
Changing only the page guard can show a page whose reads and writes still fail.
The reverse can hide a page from users who hold the server permission.

[layout.jsx](../../../../../src/app/masters/layout.jsx) only returns its children.
Its comment names “middleware”; the active session gate is [proxy.ts](../../../../../src/proxy.ts) plus handler checks.
Read [shell ownership](../shell.md) before changing page offsets or navigation chrome.

## Maintenance patterns

Two editor generations coexist.

- **Direct-fetch pages** keep rows in component state, call `fetch`, and report with `alert` or `confirm`.
  They load the full collection and filter in the browser.
  Account heads, activities, banks, categories, descriptions, documents, holidays, roles, software, and both account-head pages follow this shape.
- **Typed query pages** use TanStack Query, `apiGet`/`apiDelete`, shared table primitives, and `ResourceFormModal`.
  Deliverables and deliverable categories follow this shape.
  `ResourceFormModal` validates with Zod, posts creates, and edits with `PUT ${endpoint}/${id}`.
  Its delete path is page-owned and uses `apiDelete(`${endpoint}/${id}`)`.

Master APIs use two identifier conventions.
Most older endpoints take the record id as `?id=`.
The newer deliverable endpoints take it as a path segment.
The pages already match their endpoint; keep the convention when editing one flow.

## File notes and traps

- **Account heads.** Two tracked routes edit the same records.
  The root page uses list/add tabs and a 350 ms search debounce.
  The `accounts/` page uses an inline modal and a different guard.
  The sidebar links `/masters/accounts/account-heads`, not the root route.
  The root page normalizes `true`, `1`, and `'1'` as active.
  The `accounts/` variant tests only `!== false`, so a numeric `0` from the API renders as active.
- **Activities.** Disciplines contain activities, which contain sub-activities.
  The page calls three APIs and deletes a discipline's activities by cascade.
  Bulk add splits submitted text on newlines only, while its preview also accepts commas.
  A comma-separated entry can therefore preview as several items and save as one.
  Total bulk hours are divided across the parsed activities and rounded to two decimals.
  Activity rows read `default_manhours`; sub-activity rows read `defaultManhours`.
  The file still writes diagnostic `console.log` messages.
- **Banks.** Fields use PascalCase names (`BankCode`, `BankName`, `IsActive`) and the row key is `BankID`.
  This differs from the snake_case used elsewhere.
  `maxLength` and uppercase classes are client-side only.
- **Categories and descriptions.** Both are simple name plus `is_active` lists.
  The pages call them “expense categories” and “cash voucher descriptions”, but the APIs and server permission are settings.
  Cash-voucher and petty-cash screens consume these values.
- **Deliverables.** The two typed pages use query keys `deliverable-categories` and `deliverables-master`.
  They have no search or pagination.
  Both pass `fallback={null}` to `AccessGuard`, so a denied user sees a blank page.
- **Documents.** The API is `/api/document-master`, outside `/api/masters`.
  The page uses `fetchJSON`, so a non-JSON or unsuccessful response throws with the server message.
  It has no page guard and runs its own full-height scroll container.
- **Holidays.** The API is `/api/masters/holidays?year=`.
  The year selector is hard-coded to 2024–2028.
  `is_active` is kept in form state but has no control in the modal; new rows are active and edits preserve the stored value.
  The page has no page guard and is also read by [attendance](../../../../../src/app/employees/attendance/page.jsx).
- **Roles.** This page edits `/api/roles`, not `/api/roles-master`.
  Its permission groups are a fixed seven-module catalogue; the list is not derived from the RBAC catalogue.
  Editing parses `role.permissions` as JSON.
  The user permission editor instead updates `/api/roles-master`.
  The page has no guard.
- **Software.** Categories contain software, which contain versions.
  Each level has its own API and selection state.
  “Delete All” loops over software and sends one `DELETE` per row.
  Version notes are submitted but never shown in the table.
  The fetch checks status and content type before parsing.
- **Shared form components.** `AccessGuard` owns page visibility; `ResourceFormModal` owns create/edit state and Zod validation.
  Neither replaces handler authorization.

## Related context

- [User accounts and permissions](users/README.md), including the [permission editor](users/[id]/permissions/README.md).
- [App boundary](../README.md), [shell](../shell.md), and [API handlers](../api/README.md).
- [Client data and forms](../../../../../CODING_STANDARDS.md#client-data-and-forms) and [formatting and presentation](../../../../../CODING_STANDARDS.md#formatting-and-presentation).
- [Authentication and security](../../../../../CODING_STANDARDS.md#authentication-and-security) for handler authorization and `canModifyTargetUser`.
- Consumers include [cash-voucher create](../../../../../src/app/admin/cash-voucher/new/page.jsx), [petty-cash expenses](../../../../../src/app/admin/petty-cash-expenses/page.tsx), [payment issue](../../../../../src/app/admin/payment-issue/page.tsx), and [project documents issued](../../../../../src/app/projects/[id]/edit/tabs/DocumentsIssuedTab.tsx).
