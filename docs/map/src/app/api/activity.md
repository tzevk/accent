# src/app/api/ — activity

**Scope:** activity reference data, activity-master CRUD, application activity logs, and client activity tracking under `src/app/api/activities`, `activity-master`, and `activity-logs`.

These endpoints split into three jobs. Activity master data describes disciplines, activities, and sub-activities. Activity logs record what a user did. Client tracking turns heartbeats and page views into presence and screen-time evidence.

## Entry points

| Route                                                    | Source                                                                                      | Contract                                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT/DELETE /api/activities`                    | [activities/route.js](../../../../../src/app/api/activities/route.js)                       | Legacy grouped function/activity read and CRUD behind `settings:*`. Deleting a function deletes all its activities and sub-activities. |
| `GET/POST/PUT/DELETE /api/activity-master`               | [activity-master/route.js](../../../../../src/app/api/activity-master/route.js)             | Full Discipline -> Activity -> Sub-Activity tree. Missing activity or sub-activity tables are tolerated as empty.                      |
| `GET/POST/PUT/DELETE /api/activity-master/activities`    | [activities/route.js](../../../../../src/app/api/activity-master/activities/route.js)       | Flat activity CRUD. Detail without sub-activity cleanup lives in the master route.                                                     |
| `GET/POST/PUT/DELETE /api/activity-master/subactivities` | [subactivities/route.js](../../../../../src/app/api/activity-master/subactivities/route.js) | Flat sub-activity CRUD with duration, manhours, and rate.                                                                              |
| `GET /api/activity-master/options`                       | [options/route.js](../../../../../src/app/api/activity-master/options/route.js)             | Auth-only dropdown tree of active disciplines. No `settings:read` requirement.                                                         |
| `GET /api/activity-logs`                                 | [activity-logs/route.js](../../../../../src/app/api/activity-logs/route.js)                 | Paginated `user_activity_logs` read. Non-admin callers see only themselves.                                                            |
| `POST /api/activity-logs/track-activity`                 | [track-activity/route.js](../../../../../src/app/api/activity-logs/track-activity/route.js) | Any signed-in user reports own activity, screen time, and presence.                                                                    |

## Master-data boundaries

`activity-master` is the current tree. It returns `functions_master` rows with nested `activities_master` and `sub_activities`. The activity and sub-activity queries are individually wrapped in `try/catch`: a missing table returns an empty list instead of failing the tree.

`activity-master/options` is deliberately lighter. It requires only a session, returns active or null-status functions, and omits descriptions and timestamps. The user dashboard needs this data for self-service logging, and ordinary employees hold no settings permission.

`activities/route.js` is the older flat API. Its GET groups activities by function and returns `discipline`, `name`, and `defaultManhours`. Its DELETE supports either one activity id or a function id that cascades. The master route's DELETE cascades activities but does not delete `sub_activities`; use the master write paths with care.

`activity-master` PUT and DELETE check `ensurePermission` and then return only when the result is a `Response`. They do not inspect `authorized`. `ensurePermission` returns a `NextResponse` for denial, so the current shape still fails closed, but the pattern differs from the other handlers. Do not copy it.

## Activity logs and tracking

`GET /api/activity-logs` requires `users:read`. A non-super-admin may request only their own `user_id`; a requested mismatch returns 403. The route forces the caller's id when they are not a super admin. Pagination counts the same filters.

`POST /api/activity-logs/track-activity` deliberately has no permission gate. Any authenticated user must be able to send their own heartbeat; a `profile:read`-style gate previously blocked role-less users and silently lost presence. The user id always comes from `getCurrentUser`, never the payload.

The payload may be one event or `{ batch: true, activities: [...] }`. Each event calls `logActivity`. Heartbeats also call `updateScreenTime` and update `user_presence` with idle state and current page. `status_change` updates idle; `view_page` stores the destination (`details.to`) rather than the page left.

Empty bodies and invalid JSON return `{ success: true }` and write nothing. This is intentional for a best-effort tracker. An unauthenticated request still returns 401.

Presence is stored one row per user, upserted by the tracker. `last_seen` recency and `is_idle` derive the displayed status. [ADR-0033](../../../../../docs/adr/0033-presence-silence-counted-from-activity-evidence.md) owns presence evidence; no route should infer presence from audit rows.

## Workarounds and traps

`activity-logs` GET calls `db.end()` rather than `release()`. That closes a pooled connection instead of returning it. Treat it as an existing inconsistency, not a pattern to extend.

`track-activity` uses `request.text()` before `JSON.parse` so it can distinguish an empty body from malformed JSON. Do not replace it with `request.json()`; the empty-heartbeat behavior depends on the text check.

Activity master writes use UUID strings. Sub-activities carry `default_duration`, `default_manhours`, and `default_rate`; numeric parsing preserves decimals and maps invalid input to zero or null depending on the handler. Check the exact route before sending partial updates.

`activity-master` GET tolerates missing tables, but POST/PUT/DELETE expect them. A deployment that has never created `sub_activities` can read the tree but not write sub-activities through the flat route.

Heartbeat volume is high. The handler updates three stores per event: activity log, screen time, and presence. Batches multiply that work. Avoid adding per-event reads or long transactions to this path.

## Proof

[track-activity tests](../../../../../src/app/api/activity-logs/track-activity/route.test.ts) prove that any authenticated user is accepted, that session identity overrides payload identity, that batched events keep order, and that heartbeat presence is written. Master-data routes have no colocated tests here; use the [existing verification coverage](../../../../agents/verification-map.md).

## Related context

- [Work time](work-time.md) consumes activity assignments and logged hours.
- [Platform](platform.md) covers active-users and user-status reads over presence.
- [Attendance](attendance.md) uses activity evidence only for CRM login/logout, never employment attendance.
- [Coding standards](../../../../../CODING_STANDARDS.md) own connection and authorization rules.
