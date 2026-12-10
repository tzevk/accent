# src/app/gate

**Scope:** the intermediate role-redirect route at `/gate`.

## Purpose

A client checkpoint that waits for `SessionContext`, then sends a super-admin to `/admin/dashboard` and everyone else to `/user/dashboard`. It renders only a neutral loader while deciding.

## Entry points

| File                                             | Role                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/gate/page.jsx) | Session wait, unauthenticated redirect to `/signin`, role-based destination. |

## Boundaries and decisions

- Authentication is already enforced by [proxy.ts](../../../../../src/proxy.ts); this page is a routing convenience, not a security gate.
- The super-admin test accepts both `true` and `1`, matching [dashboard/page.jsx](../../../../../src/app/dashboard/page.jsx) and [signin](../signin/README.md).
- The loader deliberately contains no dashboard UI, so a slow session cannot flash the wrong workspace.
- There is no `?from` handling and no RBAC resource check.

## Current status and traps

- No current source links to `/gate`; sign-in and `/dashboard` navigate straight to the role dashboard. The route remains reachable by URL.
- Its decision duplicates [dashboard/page.jsx](../dashboard/README.md). Change both when the destination rule changes.
- The page has no visible chrome; it relies on `proxy.ts` plus [AuthGate.jsx](../../../../../src/components/AuthGate.jsx) for admission.

## Related context

- [Root shell](../shell.md), [signin](../signin/README.md), [dashboard](../dashboard/README.md).
