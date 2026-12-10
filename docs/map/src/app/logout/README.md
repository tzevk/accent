# src/app/logout

**Scope:** the `/logout` page and the client sign-out contract it drives.

## Purpose

Revoke the server session, then replace the whole document with `/signin`. A failed revocation stays on the page and offers a retry rather than pretending the user signed out.

## Entry points

| File                                                  | Role                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/logout/page.jsx)    | Auto-runs `logout()` on mount; shows a spinner, then an error with `Try again`. |
| [src/lib/logout.ts](../../../../../src/lib/logout.ts) | Shared client half: one in-flight POST, confirmation check, hard redirect.      |

## Boundaries and decisions

- `logout()` calls `POST /api/logout`; only `success === true` triggers navigation.
- Concurrent calls share one promise, so a double click cannot revoke twice.
- The default redirect is `window.location.replace('/signin')`. A soft `router.push` would keep the signed-out SPA mounted and let in-flight polls repopulate the old provider.
- The page is intentionally not a Server Action and holds no form state beyond the error string.

## Workarounds and traps

- No current in-repo control links to `/logout`; the Sidebar and profile call the shared helper directly. The page remains reachable by URL.
- `/logout` is not in the proxy's public allowlist. With an already-invalid cookie, the proxy redirects to `/signin` before this page mounts, so the page's failure UI is mainly for a valid session whose revocation call fails.
- The error text comes from the endpoint or transport; do not convert a failed POST into a success path.
- `src/lib/logout.test.ts` covers the ordering and shared-promise behavior; the page itself has no test in this folder.

## Related context

- [Root shell](../shell.md), [signin](../signin/README.md), [profile](../profile/README.md), [API logout handler](../api/README.md).
