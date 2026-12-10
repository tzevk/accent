# src/components/providers

**Scope:** the root TanStack Query provider.

## Entry points

| File                                                                           | Role                                                                             |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| [QueryProvider.tsx](../../../../../src/components/providers/QueryProvider.tsx) | Creates one `QueryClient` per provider mount and supplies it to the application. |

## Boundaries and decisions

- Defaults are `staleTime: 30_000`, `retry: 1`, and `refetchOnWindowFocus: false`. Feature hooks may override them.
- The client is created lazily in `useState`, so a re-render does not replace the cache. It is not a module singleton: a second provider gets a separate cache.
- The root layout places this provider above session, spell-check, tooltip, and sidebar providers. See [src/app/layout.jsx](../../../../../src/app/layout.jsx).
- Tests that render a query-using component create their own client with retries and `gcTime` tuned to the test. Do not import this provider into unit tests expecting isolation.

## Workarounds and traps

- A page that creates its own `QueryClient` does not share cache with this provider. Search for `new QueryClient` before assuming two screens share data.
- Query keys are the invalidation contract. `leadKeys`, salary workspace keys, work-period keys, and ticket keys are defined near their hooks; changing a key can silently stop invalidation.
- `retry: 1` is global. Components that must not retry authorization or rate-limit failures override `retry` themselves (for example `LeaveApplications`).
- The provider has no devtools and no persistence. A reload starts with an empty cache.

## Related context

- Root layout: [src/app/layout.jsx](../../../../../src/app/layout.jsx); app map: [src/app](../../app/README.md).
- Session state: [src/context](../../context/README.md); hooks: [src/hooks](../../hooks/README.md).
- [Components root](../README.md).
