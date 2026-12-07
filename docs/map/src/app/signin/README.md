# src/app/signin

**Scope:** the public sign-in page.

## Purpose

Authenticate a username or email with a password, seed the client session, then open the role-appropriate dashboard.

## Entry points

| File                                               | Role                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/signin/page.jsx) | Client form, `/api/login` call, session seeding, role navigation, theme toggle. |

## Flow

1. On mount, `clearSessionCache()` discards any stale client session, and the page detects Windows only to tune sizing.
2. Submit posts `{ username: email, email, password }` to `/api/login` with credentials.
3. On success, `setSessionData(data.user)` fills `SessionContext`; the page waits 50 ms for cookies, then replaces the route with `/admin/dashboard` or `/user/dashboard` based on `is_super_admin`.
4. On failure, `data.message` or the network error is shown in a `role="alert"` block.

## Boundaries and decisions

- [proxy.ts](../../../../../src/proxy.ts) allowlists `/signin` and redirects an already-authenticated visitor to `/dashboard`; [AuthGate.jsx](../../../../../src/components/AuthGate.jsx) repeats that check for client navigation.
- The page ignores the `?from=` query that the proxy and AuthGate add; it always opens a dashboard.
- The sign-in surface does not use the app Navbar. [Sidebar.jsx](../../../../../src/components/Sidebar.jsx) returns `null` on `/signin`, while the root layout still supplies providers and the toaster.
- `SIGNIN_BACKGROUND` is a module constant because `AnimatedGradient` rebuilds its WebGL program when the config identity changes; keystrokes re-render this page.
- `data-signin-theme-layer` marks the foreground snapshot for the circular theme reveal. The live gradient stays outside that layer.

## Workarounds and traps

- The 50 ms delay is an explicit cookie race workaround; do not remove it without proving the dashboard's first `/api/session` read sees the new cookie.
- Layout and font size branch on `navigator.userAgent` for Windows; this is presentation only.
- Brand colours and the logo treatment are partly literal Tailwind classes, not only semantic tokens.
- There is no password reset, MFA, or "remember me" control on this page.

## Related context

- [Root shell](../shell.md), [gate](../gate/README.md), [logout](../logout/README.md), [session context](../../../../../src/context/SessionContext.jsx).
