# src/app/users

**Scope:** the admin-facing per-user activity detail route at `/users/[id]/activity`.

## Purpose

Show one user's current status, work summary, and paginated activity log for a selected date range.

## Entry points

| File                                                                          | Role                                                                              |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [[id]/activity/page.jsx](../../../../../src/app/users/[id]/activity/page.jsx) | User header, status badge, summary cards, date/action filters, activity timeline. |

## Boundaries and decisions

- The page's own visibility test is `is_super_admin`, `role.code === 'admin'`, or the caller's own id. The activity and work-summary APIs return another person's data only to a super admin, so an `admin` role without that flag sees the header and status with an empty timeline.
- Data is assembled from four reads: `/api/users/{id}`, `/api/user-status?user_id=…`, `/api/activity-logs`, and `/api/work-summary`. `/api/screen-time` is fetched but only logged to the console; it is not rendered.
- Date presets are Today, Last 7 Days, Last 30 Days, and Custom. Changing a custom start/end date immediately becomes a query parameter and refetches the log.
- The timeline limit selector requests 25, 50, 100, or 200 rows. Action labels are mapped to local badge colours.
- `UserActivityCard` and `StatusBadge` own the presence/status presentation; this page supplies the merged user/status object.

## Workarounds and traps

- `log.details` is passed straight to `JSON.parse` inside render. A non-JSON details string throws during render; there is no guard here.
- The activity page is singular (`/activity`). Other admin components link to `/users/:id/activities` (plural), which has no route in the current tree. Those links are broken until a route or the link path changes.
- The permission test compares a role code, not a permission grant; the server still enforces access on each API.
- [page.test.tsx](../../../../../src/app/users/[id]/activity/page.test.tsx) proves admission, that the header names the requested person, and the summary cards.

## Related context

- [Profile](../profile/README.md), [employees](../employees/README.md), [activity normalization explanation](../../../../../docs/explanations/ACTIVITY_NORMALIZATION.md), [API boundary](../api/README.md).
