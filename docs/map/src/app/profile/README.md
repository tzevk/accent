# src/app/profile

**Scope:** the signed-in user's own profile page.

## Purpose

Show and edit the current account's basic identity fields, and provide a sign-out action. It is a self-service form, not the administrative user editor.

## Entry points

| File                                                | Role                                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/profile/page.jsx) | `useSessionRBAC` identity, editable profile form, `PUT /api/users`, sign-out. |

## Boundaries and decisions

- The page has no `AccessGuard`; it relies on the global proxy and on `SessionContext` for identity.
- Save sends the whole form (including `id`, `employee_id`, and `role_name`) to `PUT /api/users`. The API, not this page, decides which fields a user may change.
- The “Security” card does not change a password; it points to the Users section or an administrator reset.
- Sign-out delegates to [src/lib/logout.ts](../../../../../src/lib/logout.ts), so the same revoke-then-replace ordering applies.

## Workarounds and traps

- No current navigation item links to `/profile`; the route is reached by URL.
- The page reads both camelCase and snake_case identity fields from the session (`firstName` / `first_name`, `mobile` / `phone`), then writes the snake_case shape back.
- Loading and not-signed-in branches render plain text outside the app chrome; the normal branch renders `Navbar` itself.
- The redirect on a lost session is handled by the proxy and `AuthGate`, not by this page.

## Related context

- [Root shell](../shell.md), [logout](../logout/README.md), [users activity](../users/README.md), [session context](../../../../../src/context/SessionContext.jsx).
