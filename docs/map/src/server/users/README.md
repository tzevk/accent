# src/server/users

**Scope:** user-administration server logic. This folder currently contains one file, [permission-editor.ts](../../../../../src/server/users/permission-editor.ts).

The Permission Editor writes a User's flat permissions and field-permission snapshot. It refuses a stale editor and grants the caller does not hold. It writes an audit row inside the same transaction.

## Caller contract

The route supplies:

- `db`: a pooled `mysql2` connection.
- `actor`: the authenticated editor, including permissions and role hierarchy.
- `payload`: id plus `permission_edit.before` and `permission_edit.after`.
- `audit`: optional IP address and user agent.

The module owns the transaction with `beginTransaction`, `commit`, and `rollback`. The caller owns connection release.

The route in `src/app/api/users/route.js` performs authentication and passes the user. `updateUserPermissions` re-checks target and grant rules before writing.

## Write workflow

1. Parse the request with `permissionEditorSchema`. A malformed body throws 400.
2. Lock the target User row with `FOR UPDATE`. A missing or deleted User throws 404.
3. Run `canModifyTargetUser`. Non-super-admins cannot modify a super-admin or an equal/higher hierarchy account.
4. Run `validateUserGrants` for self-update restrictions.
5. Compare the stored permissions and field permissions with the client's `before` snapshot. A mismatch throws 409.
6. Collect newly added flat permissions and newly enabled module actions.
7. Reject a grant the actor does not possess, including project-scope changes.
8. Write `users.permissions` and `users.field_permissions`.
9. Read the persisted values back. A parse failure throws 500.
10. Insert an `audit_logs` row with `update_permissions`, resource `user_permissions`, old and new persisted JSON, IP, and user agent.

## Permission boundaries

- Flat permissions are a JSON array of strings.
- Field permissions are a JSON object stored in `users.field_permissions`.
- `validateUserGrants` and `checkPermission` come from `src/utils/api-permissions` and `src/utils/permissions`.
- A field action can only be granted when the actor already has that module action.
- Project scopes use `parseProjectScopes`, `hasProjectAction`, and `PROJECT_ACTIONS` from `src/lib/project-rights/grants`.
- Only the persisted values are audited. A failed write leaves no audit row.
- `invalidateUserCache` is not called here. The route must invalidate the changed user after success.

## Workarounds and traps

- The `before` snapshot is a concurrency token, not display data. It is compared structurally, not by string order.
- Stored JSON may be text or an object. Invalid JSON reads as `null`; the next stale check then handles the mismatch.
- An empty permission string array is valid. A missing value is `null`.
- `isPermissionEditorRequest` detects the shape by the `permission_edit` key. Route code chooses this path before the generic User edit.
- The audit row records the actor's username or full name, with `Unknown` fallback. It does not write an update timestamp; `audit_logs` defaults own it.

## Related context and proof

- [Project membership and explicit scoped grants](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md)
- [Project permissions design](../../../../../docs/app/projects/permissions-design.md)
- [Authentication and security standards](../../../../../CODING_STANDARDS.md)
- `e2e/specs/user-administration.spec.ts` and `e2e/fixtures/user-administration.ts` exercise administration flows.
- The surrounding User routes are in `src/app/api/users/route.js` and `src/app/api/users/[id]`.
