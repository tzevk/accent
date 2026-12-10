# src/proxy.ts and src/instrumentation.js

**Scope:** the request proxy in front of matched routes and the server-startup instrumentation file.

[`src/proxy.ts`](../../../src/proxy.ts) validates the session, rate-limits API traffic, and applies the public-path gate.
[`src/instrumentation.js`](../../../src/instrumentation.js) is registered at server startup; its `register()` body is empty.

## Entry points

| Path                                                                      | Current role                                                                                                |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`src/proxy.ts`](../../../src/proxy.ts)                                   | Exports `proxy(req)` and `config.matcher`; decides public access, session validity, and API limits.         |
| [`src/utils/session-probe.ts`](../../../src/utils/session-probe.ts)       | Hashes the cookie, reads `sessions JOIN users` through the proxy pool, and caches the verdict per instance. |
| [`src/utils/rate-limit-store.ts`](../../../src/utils/rate-limit-store.ts) | MySQL fixed-window buckets for the categories that need shared counters.                                    |
| [`src/utils/proxy-db.ts`](../../../src/utils/proxy-db.ts)                 | Proxy-local MySQL pool, separate from the application pool.                                                 |
| [`src/instrumentation.js`](../../../src/instrumentation.js)               | Next.js startup hook. It registers no work.                                                                 |

## Request order

1. Cleanup runs on every request, but its sweep is throttled. The MySQL bucket sweep is fired without awaiting it.
2. The proxy reads the `session` cookie and validates it once. A missing cookie returns false without a query.
3. API routes are rate-limited before the public-path decision. `OPTIONS` requests and non-`/api` paths skip the limiter.
4. Public paths pass. An authenticated visitor on `/signin` redirects to `/dashboard`.
5. Protected API requests get a 401 JSON body; protected page requests redirect to `/signin?from=<path>`.
6. Protected responses get `Cache-Control: no-store, must-revalidate` and `Pragma: no-cache`; protected API responses also receive limit headers.

Admin gating is not in the proxy. [`src/app/admin/layout.tsx`](../../../src/app/admin/layout.tsx) owns the DB-backed role check; see [ADR-0022](../../../docs/adr/0022-admin-shell-permission-gate.md).

## Public surface

`PUBLIC_PATHS` is an exact-match map. It covers the login, logout, and session bootstrap; the attendance webhook; the health probe; the cron route; and page or static entries. The exact entries live in the source and [ADR-0014](../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md).
Machine-only entries carry their own boundary in the handler: the webhook checks a Bearer secret, and the cron route checks `CRON_SECRET`.

Only the asset trees `/_next`, `/public`, and `/uploads` use prefix matching. A new API path is a security decision; update ADR-0014 and [`scripts/route-auth-allowlist.json`](../../../scripts/route-auth-allowlist.json) together.

## Rate limits

The limiter runs only on `/api` and skips `OPTIONS`.
`auth` and `heavy` count in MySQL fixed windows shared across instances; `session`, `dashboard`, and `api` use a per-instance in-memory map.
DB-backed buckets throttle until the window ends; memory-backed categories also apply a block period.

Identity uses only the platform-set `x-vercel-forwarded-for` header and a session token the proxy actually validated. Client-supplied `x-forwarded-for` is ignored; a missing trusted header keys as `unknown`, and a caller without a validated session keys as `anon`.
The `heavy` category is selected by `export`, `download`, or `bulk` appearing anywhere in the API path, after the more specific auth, session, and dashboard checks.

A 429 carries `Retry-After` and the `X-RateLimit-*` headers.
Limiter storage and the session probe fail differently: a rate-limit database error allows the request and logs it, while a session-probe database error denies unless a fresh cached verdict exists.

## Boundaries and decisions

- The proxy authenticates only; every handler still authorizes its resource with `ensurePermission` or another approved guard. [ADR-0011](../../../docs/adr/0011-session-validation-in-proxy-and-handlers.md) owns that split and the `src/proxy.ts` placement beside `src/app`.
- Session verdicts, valid or invalid, are cached per instance. The bound is set by ADR-0011 and ADR-0013, so revocation and deactivation propagate within it.
- [`next.config.ts`](../../../next.config.ts) raises the proxy body buffer to `28mb` because Next buffers request bodies when a proxy runs. The upload route still enforces its own 20 MB limit and rasterizes images.
- The proxy imports relative modules on purpose. It must not share the application module graph or `globalThis.__dbPool`.

## Workarounds and traps

- A local request without `x-vercel-forwarded-for` is limited as `unknown`; manual API testing can consume a shared bucket.
- The `heavy` match is a substring test, not a route-segment test.
- A non-limited public route returns early and receives no proxy-set cache-control or rate-limit headers.
- `cleanupRateLimitStore()` does not await the database sweep; failures are logged inside the store.
- `src/instrumentation.js` has a schema-initialization comment, but `register()` is empty. The migration runner is the apply path; see [database rules](../../../CODING_STANDARDS.md#database-and-data-invariants).

## Existing proof

- [`e2e/specs/session.spec.ts`](../../../e2e/specs/session.spec.ts) covers a signed-out redirect, a wrong-password 401, and an employee redirected away from the admin dashboard.
- [`src/utils/session.test.ts`](../../../src/utils/session.test.ts) covers session token and revocation helpers, not proxy routing.
- No focused unit test of `src/proxy.ts` was found.
- ADR-0011's `npm run build:e2e` check is historical; that script is absent from current `package.json`. Use the [verification map](../../../docs/agents/verification-map.md) and [testing rules](../../../CODING_STANDARDS.md#testing-and-verification).

## Related context

- [API handler context](app/api/README.md)
- [Session context guide](context/README.md)
- [ADR-0013: rate-limit identity and store](../../../docs/adr/0013-rate-limit-identity-and-store.md)
