# src/app/api/ — platform

**Scope:** the health probe, audit logs, online-user and presence reads, and the Work Session page-close beacon under `src/app/api/health`, `audit-logs`, `active-users`, `user-status`, and `work-sessions/close`.

These endpoints expose platform state, not domain records. They are small, cross-cutting, and easy to overlook when authorization changes.

## Entry points

| Route                           | Source                                                                                  | Contract                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /api/health`               | [health/route.js](../../../../../src/app/api/health/route.js)                           | Unauthenticated liveness probe returning `{ status: 'ok' }` only.                                     |
| `GET /api/audit-logs`           | [audit-logs/route.ts](../../../../../src/app/api/audit-logs/route.ts)                   | Filtered, paginated read across the `access`, `payroll`, and `activity` sources.                      |
| `GET /api/active-users`         | [active-users/route.js](../../../../../src/app/api/active-users/route.js)               | Admin-only list of users seen in the last ten minutes, with current page and active-session duration. |
| `GET /api/user-status`          | [user-status/route.js](../../../../../src/app/api/user-status/route.js)                 | Presence for all users (admin) or selected users (admin or self), with optional today stats.          |
| `POST /api/work-sessions/close` | [work-sessions/close/route.ts](../../../../../src/app/api/work-sessions/close/route.ts) | Ends the session user's active Work Session from a `pagehide` beacon.                                 |

## Health boundary

`health` is one of the few public proxy paths. [ADR-0014](../../../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md) owns the allowlist. Its source comment forbids data-bearing fields: no pool stats, versions, or internals. Keep it a fixed `ok` body.

## Audit logs

`GET /api/audit-logs` requires a session and reads `access`, `payroll`, and `activity` through [src/server/audit-log/query.ts](../../../../../src/server/audit-log/query.ts). Each source carries its own read gate:

- `access` (`audit_logs`) requires `users:read` or `admin_audit_logs:read`.
- `activity` (`user_activity_logs`) requires `admin_audit_logs:read`.
- `payroll` (`payroll_audit_logs`) requires `payroll:read`.
- Activity rows whose `resource` starts with `payroll_` also require `payroll:read`.

Client telemetry is excluded by its server-stamped `details.referer` key, because `track-activity` accepts any action type. Stored JSON that does not parse returns as raw text. The route releases its connection rather than ending it.

The route is GET only. Proof lives in [audit-logs route tests](../../../../../src/app/api/audit-logs/route.test.ts) and [audit-logs page tests](../../../../../src/app/admin/audit-logs/page.test.tsx).

## Presence reads

`active-users` requires super admin or `role.code === 'admin'`. It reads `user_presence` joined to `users` and `roles_master`, filters `last_seen` to the last ten minutes, excludes deleted and inactive users, and includes the newest active `user_work_sessions` duration. It intentionally avoids `GROUP BY` and the old audit-log aggregation.

`user-status` requires admin when no `user_id` is supplied. Selected reads accept comma-separated ids; the non-admin check only requires the caller's id in that list. Multiple ids return an array; one id returns an object.

Status is derived by `getStatusFromActivity(seconds_since_activity, is_idle)`:

- No presence row or no recency is offline.
- A recent heartbeat with `is_idle` is idle.
- Otherwise the user is online.

Only online users surface `session_duration`. The all-users read includes it as a correlated subquery; the selected-users read also includes it. Recency and duration are computed with SQL `TIMESTAMPDIFF`, not host timestamps.

`include_stats` defaults to true. Stats come from three batched queries regardless of user count: `user_daily_summary`, `user_screen_time`, and `user_work_sessions`. Missing rows merge as zeros. `include_stats=false` skips those queries.

[ADR-0033](../../../../../docs/adr/0033-presence-silence-counted-from-activity-evidence.md) owns presence evidence. Presence comes from the tracker in [activity](activity.md), not from audit rows.

## Work Session close

`work-sessions/close` requires a session but no permission. It ends only the caller's active sessions, marked `endSource: 'beacon'`. A browser-reported `closedAt` is forwarded when parseable; otherwise the database stamps the end. Duplicate beacons write nothing.

The shared close path is [src/utils/work-session-close.js](../../../../../src/utils/work-session-close.js). Logout, the beacon, and the stale-session sweep all use it, so the three exits cannot drift. The route must not accept a user id from the body.

## Workarounds and traps

Both `active-users` and `user-status` accept a super admin or `role.code === 'admin'` for administrative presence reads.

`user-status` returns an object for one requested id and an array for several. A caller that always expects an array will break on the single-user path. The tests assert both shapes indirectly.

The non-admin guard checks only whether the requested list includes the caller's id. A non-admin can therefore send `user_id=<self>,<other>` and receive both rows. Treat this as a current authorization gap; do not build a client that relies on the narrower intent.

`user-status` validates ids by `parseInt` and `Number.isInteger`; `?user_id=abc` returns 400, but a mixed list drops invalid entries. An empty result after filtering returns 400.

`work-sessions/close` logs a warning for an unreadable body but still ends the session. That is intentional: a beacon must not leave a session open.

## Proof

[user-status tests](../../../../../src/app/api/user-status/route.test.ts) cover admin enumeration, self-only access, presence-derived status, batched stats, online-only duration, and invalid ids. [work-session close tests](../../../../../src/app/api/work-sessions/close/route.test.ts) cover auth, session identity, reported close time, unreadable bodies, and body-id rejection. Audit log proof lives in [route.test.ts](../../../../../src/app/api/audit-logs/route.test.ts) and [page.test.tsx](../../../../../src/app/admin/audit-logs/page.test.tsx). Health has no colocated route test here; use the [existing verification coverage](../../../../agents/verification-map.md).

## Related context

- [Activity](activity.md) owns presence writes and screen-time updates.
- [Work time](work-time.md) owns Work Periods and dashboards.
- [Attendance](attendance.md) covers the separate employment-attendance projection.
- [Identity](identity.md) owns login, logout, and session revocation.
- [Authentication and security](../../../../standards/security.md) owns the public-path boundary.
