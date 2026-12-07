# src/app/work-logs

**Scope:** the `/work-logs` page for the signed-in user's own daily work log.

## Purpose

Capture what the user plans to do and what they did, with optional project, category, priority, status, and time spent. Entries are filtered to one date.

## Entry points

| File                                                  | Role                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/work-logs/page.jsx) | Date/type filters, create/edit modal, delete, project lookup. |

## Boundaries and decisions

- The page uses `useSessionRBAC` only to obtain the session user and loading state; it does not check an RBAC resource. The proxy and `/api/work-logs` authorize.
- `GET /api/work-logs?start_date=&end_date=&log_type=` loads the selected day. In practice both start and end are the same `selectedDate`.
- `POST /api/work-logs` creates; `PUT /api/work-logs` updates with the log id; `DELETE /api/work-logs?id=…` removes.
- `GET /api/projects` populates the optional project picker. The label prefers `project_id` plus `name`, falling back to `Project #id`.
- Log types are `plan`, `done`, and `note`. Status values are `pending`, `in_progress`, `completed`, and `blocked`.
- The page is not linked from the current Sidebar or Navbar. Admin activity views call the same `/api/work-logs` endpoint, but this route is reached directly.

## Workarounds and traps

- The no-user branch calls `router.push('/signin')` during render and then returns `null`; it is a render-time side effect, not an effect.
- `fetchProjects` runs inside the same effect as `fetchLogs`, so changing the date or type re-fetches the project list even though it does not depend on either.
- Deleting has no optimistic update; the list refetches after success.
- The form uses `time_spent` in minutes as a free number; there is no conversion or validation beyond the browser input.
- No test file exists in this folder.

## Related context

- [Dashboard](../dashboard/README.md), [user pages](../user/README.md), [API boundary](../api/README.md).
