# src/app/api/ — access control

**Scope:** user accounts, the permission editor, roles, role masters, and permission grants under `src/app/api/users`, `src/app/api/roles`, `src/app/api/roles-master`, `src/app/api/roles/list`, and `src/app/api/permissions`.

These endpoints decide who can sign in and what an authenticated account may do. They are the administrative counterpart to the session handlers in [identity](identity.md).

## Entry points

| Route                            | Source                                                                                    | Contract                                                                                                                                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT/DELETE /api/users` | [users/route.js](../../../../../src/app/api/users/route.js)                               | Lists active users; creates Employee or Vendor accounts; updates grants and account state; soft deletes and revokes sessions. GET joins the live Vendor and emits `vendor_name`/`member_kind`. |
| `GET/PUT/DELETE /api/users/[id]` | [users/[id]/route.js](../../../../../src/app/api/users/[id]/route.js)                     | Single account read and update. Ownership columns are immutable here; deactivation and deletion revoke sessions.                                                                               |
| `GET /api/users/list`            | [users/list/route.js](../../../../../src/app/api/users/list/route.js)                     | List-page projection with stats, joining the legacy `roles` table rather than `roles_master`; also emits `vendor_name`/`member_kind` from the live Vendor.                                     |
| `POST /api/users/reset-password` | [users/reset-password/route.js](../../../../../src/app/api/users/reset-password/route.js) | Admin password reset with target hierarchy checks, bcrypt hash, session revocation, and cache invalidation.                                                                                    |
| `GET/POST/PUT /api/permissions`  | [permissions/route.js](../../../../../src/app/api/permissions/route.js)                   | Permission catalog and per-user/per-role reads. Mutations are super-admin-only; PUT is a bulk transactional form.                                                                              |
| `GET/POST/PUT /api/roles-master` | [roles-master/route.js](../../../../../src/app/api/roles-master/route.js)                 | Role CRUD against `roles_master`, including role permissions and hierarchy.                                                                                                                    |
| `GET /api/roles/list`            | [roles/list/route.js](../../../../../src/app/api/roles/list/route.js)                     | Auth-only id/name/code list for account forms.                                                                                                                                                 |
| `GET/POST/PUT/DELETE /api/roles` | [roles/route.js](../../../../../src/app/api/roles/route.js)                               | Legacy `roles` table CRUD. Used by older account forms; clearance changes the whole user cache.                                                                                                |

## Account ownership and grants

`users` selects the account's owner (`employee_id` or `vendor_id`) and `account_type` before every mutation. `ownershipChangeRequested` in [src/utils/account-links.ts](../../../../../src/utils/account-links.ts) rejects any attempt to change those through PUT with 409. Accounts must be created or repaired through the dedicated paths.

`validateUserGrants` in [src/utils/api-permissions.js](../../../../../src/utils/api-permissions.js) prevents privilege escalation:

- A non-super-admin cannot grant `is_super_admin`.
- A non-super-admin cannot assign a role of equal or higher hierarchy.
- A non-super-admin cannot grant a permission they do not hold.
- A non-super-admin cannot change their own role or permissions.

`canModifyTargetUser` separately blocks modification or deletion of super admins and of equal-or-higher hierarchy users. [SEC-04 tests](../../../../../src/app/api/users/sec04-privilege-escalation.test.ts) cover these cases, including reset-password.

Creation validates `account_type`. Employee accounts require a numeric `employee_id` and forbid `vendor_id`. Vendor accounts require `vendor_id` and forbid `employee_id`. An Employee or Vendor row can own only one live account; the ownership check runs in the creation transaction after locking that owner row with `FOR UPDATE`, and a second account returns 409.

Both user projections (`GET /api/users` and `GET /api/users/list`) left-join `vendors` on the account's `vendor_id` with `isDelete = 0` and emit the live `vendor_name` plus a computed `member_kind`: `'external'` only when `account_type = 'vendor'`, `vendor_id` is set, a live Vendor row exists, and `employee_id` is null; otherwise `'employee'`. These fields feed Project Team and assignment candidate pickers; do not substitute client-supplied vendor names or drop the live-vendor join. [Vendor-candidate tests](../../../../../src/app/api/users/vendor-candidate-fields.test.ts) prove both projections emit the fields. The collection GET returns only active/status-active accounts; `users/list` keeps inactive rows for its stats, so the two candidate sources differ.

## Permission editor

A PUT body carrying `permission_edit` is routed to [src/server/users/permission-editor.ts](../../../../../src/server/users/permission-editor.ts) instead of the generic update. This path:

- Locks the target row and compares the submitted `before` snapshot.
- Writes only `permissions` and `field_permissions`.
- Rejects newly enabled nested actions, module sections, and project scopes the caller does not hold.
- Writes an `audit_logs` row in the same transaction.
- Invalidates the target cache only after commit.

A stale `before` snapshot returns 409 with no write. [permission-editor tests](../../../../../src/app/api/users/permission-editor.test.ts) prove the transaction, audit snapshots, and escalation checks.

## Roles and cache behavior

`roles_master` is the current role table used by login, users, ticket departments, and project policy. `roles` is a legacy table still read by `users/list` and the legacy role route. Check which table a caller uses before changing role data.

Any role permission change through `roles` or `roles-master` clears the entire in-memory user cache. A role change through `permissions` invalidates each affected user instead. Per-user permission changes invalidate only that user. Without this, the 60-second cache in [identity](identity.md) would keep old grants active. [roles tests](../../../../../src/app/api/roles/route.test.ts) assert the whole-cache invalidation on PUT and DELETE.

`permissions/route.js` reads are super-admin-only when `type` is anything other than `meta`. `meta` is open to all callers because it returns only the static resource and permission catalogs.

## Employee link repair

`POST /api/users/[id]/employee-link-repair` is the controlled way to move a login to a different Employee. It requires `users:update` plus super admin, a positive user id, an Employee id or null, and a reason of at most 2,000 characters.

The repair runs in one transaction in [src/utils/account-link-repair.ts](../../../../../src/utils/account-link-repair.ts). It rejects an active account, a target Employee already owned by another login, and an account with recorded history in assignments, work logs, sessions, activity logs, screen time, work logs, or leave. A history read that fails aborts the repair. It writes a `user_account_link_repairs` audit row with the authenticated actor, then revokes sessions and invalidates the cache.

An unexpected failure returns 409 with "no changes were committed". [repair tests](../../../../../src/app/api/users/[id]/employee-link-repair/route.test.ts) prove the history gates, audit binding, rollback, and fail-closed behavior.

## Deactivation, deletion, and proof

Deactivation through either users route sets `is_active = 0` and `status = 'inactive'`, then calls `revokeAllUserSessions`. Deletion sets `isDelete = 1`, revokes every session, and invalidates the cache. [SEC-05 tests](../../../../../src/app/api/users/sec05-deactivation.test.ts) prove the revocation calls.

Account creation rejects legacy `username`/`user_id` ownership fields on Employee writes. [account-creation tests](../../../../../src/app/api/users/account-creation.test.ts) also prove role-less Employee accounts receive only `leaves:read` and `leaves:create`, never `leaves:approve`, and that Vendor creation locks the Vendor row and refuses a second owner with 409.

User projections never select `password_hash`. [SEC-07 tests](../../../../../src/app/api/users/sec07-pii-leakage.test.ts) assert that for the collection, item, create, update, and list handlers.

## Workarounds and traps

`users` creation runs both Employee and Vendor account creation in a transaction. The `finally` block rolls back any open transaction and releases the connection; preserve that ordering when editing.

The generic PUT allowlist excludes `password_hash`. Do not add it: password changes belong to [settings/password](identity.md) and reset-password.

`member_kind` is a read-time projection, not a stored user column. A vendor account with a missing/deleted Vendor or an Employee link reads as `'employee'` with a null `vendor_name`; External Team Member eligibility is enforced again by the project-team route.

`permissions` PUT uses raw `START TRANSACTION`/`COMMIT`/`ROLLBACK` on one connection and releases it inside an inner `finally`. A thrown operation rolls back, but error handling is duplicated between the inner and outer blocks.

The permission-editor audit IP trusts only `x-vercel-forwarded-for`; absent that header it records `unknown`. Do not substitute a client-controlled header.

`users/list` stats count `status = 'inactive'` or `NULL` as inactive, while the collection GET returns only active accounts. The two lists are not interchangeable.

## Related context

- [People](people.md) owns Employee records and linked-account deletion rules.
- [Identity](identity.md) owns login, logout, session caching, and self-service password changes.
- [Project rights](../../../../../src/lib/project-rights/index.ts), [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md), and ADR-0042 own project-scope behavior and External Team Member participation.
- [Authentication and security](../../../../../CODING_STANDARDS.md#authentication-and-security) owns the enforceable rules.
- [Existing verification coverage](../../../../agents/verification-map.md) locates runtime proof.
