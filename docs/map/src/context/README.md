# src/context/

**Scope:** the client-side session state shared by the app shell, navigation, and pages.

[`SessionContext.jsx`](../../../../src/context/SessionContext.jsx) is the only file in this folder.
It provides the signed-in user, loading state, a client permission check, and a bridge that lets the sign-in page seed the provider before navigation.

## Entry points

| Export                 | Current role                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionProvider`      | Holds `user`, `loading`, and `authenticated`; fetches `/api/session`; exposes `can`, `refreshSession`, `setUserData`, `RESOURCES`, and `PERMISSIONS`. |
| `useSession()`         | Reads the context. Returns safe defaults outside a provider: no user, loading, no permissions.                                                        |
| `setSessionData(user)` | Module bridge used by the sign-in page to set the provider state immediately after login. It reaches only a mounted provider.                         |
| `clearSessionCache()`  | Sets a module flag. The flag is never read, and there is no client-side session cache to clear.                                                       |

## Session lifecycle

`SessionProvider` starts with `loading: true` and no user. This matches the server render and avoids a hydration mismatch.

`fetchSession()` requests `/api/session` with `credentials: 'include'` and no client cache.
It runs after mount, on every pathname change, and when the tab becomes visible.
The visibility and route-change triggers exist so an admin's permission change in another tab becomes visible after navigation or focus.

The response handling has three distinct outcomes:

- `401` clears the user and marks the session unauthenticated.
- Another error status preserves the current state instead of logging the user out.
- A network or JSON error is logged and also preserves the current state.

`loading` becomes false in `finally`.
`fetchingRef` drops a second fetch while one is in flight; a refresh is not queued.

On first load there is no existing state to preserve, so a non-401 failure ends with `loading: false` and no authenticated user.
[`AuthGate`](../../../../src/components/AuthGate.jsx) then sends the visitor to `/signin`.

## Login and refresh bridge

[`src/app/signin/page.jsx`](../../../../src/app/signin/page.jsx) calls `setSessionData(data.user)` after a successful login.
That sets the provider state before the route change, so the dashboard does not wait for another `/api/session` round trip.
The sign-in page also calls `clearSessionCache()`, which has no effect on the current fetch path.

`refreshSession()` calls the same fetch path.
[`src/app/projects/page.jsx`](../../../../src/app/projects/page.jsx) and the project edit form call it on mount so access changes made elsewhere are reflected.
The provider also exposes `setUserData`; no current consumer calls that context setter.

## Permission boundary

`can(resource, permission)` returns false when there is no user and wraps `checkPermission` in a `try/catch`.
The underlying helper merges role and user grants, and a truthy `is_super_admin` bypasses the check.
`RESOURCES` and `PERMISSIONS` are re-exported through the context so consumers do not need a second import.

This check controls what the browser renders. It is not authorization.
Route handlers still call `ensurePermission`, `getCurrentUser`, or `getServerAuth`; see [ADR-0011](../../../../docs/adr/0011-session-validation-in-proxy-and-handlers.md) and the [authentication rules](../../../../CODING_STANDARDS.md#authentication-and-security).

## Consumers

- [`src/app/layout.jsx`](../../../../src/app/layout.jsx) mounts `SessionProvider` around the shell.
- [`AuthGate`](../../../../src/components/AuthGate.jsx) uses `loading` and `authenticated` as the client fallback for a stale cookie or a missed proxy route.
- [`ActivityTracker`](../../../../src/components/ActivityTracker.jsx) reads `authenticated`; the activity hooks read `user`.
- [`src/utils/client-rbac.js`](../../../../src/utils/client-rbac.js) exposes `useSessionRBAC`, which the Sidebar, Navbar, and `AccessGuard` use.
- Pages read `user`, `loading`, `can`, or `refreshSession` directly; the Sidebar account menu revokes through `src/lib/logout.ts`.

## Workarounds and traps

- `clearSessionCache()`'s `forceNextFetch` flag and `fetchSession`'s `_force` argument are inert. The provider always calls the server when it fetches, so there is no cache to bypass.
- A concurrent `refreshSession()` is dropped while another fetch is active. There is no promise queue and no abort controller.
- The module-level provider updater means `setSessionData()` targets the last mounted provider. Server rendering has no provider to update.
- The context has no `error` field. Consumers see `loading: false` with a null user after a failed first read.
- `useSession()` outside a provider returns the context defaults, including permanent `loading: true`; this is a fallback, not a supported app state.
- Client permission checks can become stale for up to the next navigation, visibility change, or explicit refresh. The server check remains authoritative.

## Related context

- [Session terms in the glossary](../../../../GLOSSARY.md) distinguish a login Session from a Work Session.
- [Runtime proxy guide](../runtime.md) explains the server-side validation and public paths.
- [Hooks guide](../hooks/README.md) explains the activity and idle hooks that depend on this context.
- [Coding standards: client data and forms](../../../../CODING_STANDARDS.md#client-data-and-forms)
