# src/app/dashboard

**Scope:** the `/dashboard` role redirector and the reusable user dashboard rendered by `/user/dashboard` and admin live monitoring.

## Purpose

Separate routing from dashboard content. `/dashboard` decides where a signed-in user belongs; `user-dashboard.jsx` renders the personal attendance and project-activity workspace.

## Entry points

| File                                                                                | Role                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/dashboard/page.jsx)                               | Waits for `SessionContext`; sends super-admins to `/admin/dashboard`, others to `/user/dashboard`, unauthenticated visitors to `/signin`. |
| [user-dashboard.jsx](../../../../../src/app/dashboard/user-dashboard.jsx)           | Personal dashboard component with attendance tiles, reminders, and lazy project activity.                                                 |
| [layout.jsx](../../../../../src/app/dashboard/layout.jsx)                           | Pass-through layout.                                                                                                                      |
| [user-dashboard.test.tsx](../../../../../src/app/dashboard/user-dashboard.test.tsx) | JSDOM contract tests for the dashboard.                                                                                                   |

## Data and state boundaries

- Attendance comes from one React Query keyed `['users', userId, 'attendance']` and `GET /api/users/:id/attendance`. It refetches on mount and every window focus, but has no polling timer.
- Project assignments come from a separate `fetch('/api/users/:id/activity-assignments')`. The shell loader waits for both the assignment effect and the attendance query, so neither can leave the spinner running.
- The activity table reads paged history separately from the shell's assignment snapshot. The snapshot still supplies project choices, document counts, and reminder evidence.
- Assignment and attendance load states are deliberately separate: `loading`, `ok`, `empty`, `error`. A failed read never renders as “nothing recorded”.
- Log In is the first app entry for the day and stays fixed across refetches. Log Out is always an em dash because latest app access is not a sign-out.
- The `app-access-recorded` window event cancels and invalidates the viewed user's attendance query. A stale acknowledgement for another user is ignored.
- `useActivityLogReminder` uses the latest saved-activity timestamp from the assignments payload, plus a per-user/day localStorage baseline. The pending-entry dialog is session-scoped and wins over the two-hour reminder.
- `TodoList` and `ProjectActivityAssignments` are lazy. The Tasks panel mounts only after the `toggleTodoPanel` event.

## Workarounds and traps

- `WarningDialog` mounts only while open, calls `showModal()` on mount, and closes on unmount so focus returns. Its close listener ignores the extra close that React StrictMode queues during the double mount.
- The clock and idle badge are memoized so their timers do not re-render the whole dashboard.
- A “no value” figure is the repository-wide em dash from `src/lib/format.js`; do not substitute `--:--`.
- The admin live-monitoring viewer imports this component with `verifiedUser` and `backTo`. The reminder stays off for that borrowed view, and the back button returns to the admin page.
- The page-close beacon moved to the app-wide `ActivityTracker`; do not reintroduce it here.
- The test suite pins the blank Log Out tile, the absence of messages/todos/work-log requests on open, per-user query isolation, recovery from an attendance error, the acknowledgement race, and reminder project gating.

## Related context

- [User dashboard route](../user/README.md), [root shell](../shell.md), [attendance page](../employees/attendance/README.md), [running timer and idle behavior](../../../../../src/hooks/useIdleMonitor.js).
- [ADR-0007](../../../../../docs/adr/0007-device-punches-override-stored-times.md), [ADR-0027](../../../../../docs/adr/0027-dashboard-attendance-state-cues.md).
