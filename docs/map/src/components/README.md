# src/components

**Scope:** shared application components, feature subdirectories, colocated tests, and UI primitives under `src/components/`.

This folder holds client components used by route pages. Some are whole screens; others are field-level primitives.
A file below a feature folder (`leads/`, `payroll/`, and so on) belongs to that feature's guide, not this one.

## Entry points

| File or group                                                                                                                                                                                                                                        | Responsibility                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [AccessGuard.jsx](../../../../src/components/AccessGuard.jsx), [AuthGate.jsx](../../../../src/components/AuthGate.jsx), [SkipToMainLink.jsx](../../../../src/components/SkipToMainLink.jsx)                                                          | Permission gate, client-side session fallback, and the dashboard-only skip link.                                                                                         |
| [ActivityTracker.jsx](../../../../src/components/ActivityTracker.jsx)                                                                                                                                                                                | Reports page views and sends the Work Session close beacon on `pagehide` when authenticated.                                                                             |
| [ActiveUsersMonitor.jsx](../../../../src/components/ActiveUsersMonitor.jsx), [StatusBadge.jsx](../../../../src/components/StatusBadge.jsx), [UserActivityCard.jsx](../../../../src/components/UserActivityCard.jsx)                                  | Presence presentation; thresholds are under two minutes online, under ten idle, otherwise away/offline.                                                                  |
| [ActivityAssignmentModal.jsx](../../../../src/components/ActivityAssignmentModal.jsx), [ActivityAssignmentsSection.jsx](../../../../src/components/ActivityAssignmentsSection.jsx)                                                                   | Legacy Project Activity assignment dialog and the employee dashboard activity counters.                                                                                  |
| [EmployeeHub.tsx](../../../../src/components/EmployeeHub.tsx)                                                                                                                                                                                        | Full employee directory and editor host. Pay affordances require `payroll:read`; see [employees/](employees/README.md).                                                  |
| [LeaveApplications.tsx](../../../../src/components/LeaveApplications.tsx), [LeaveLoginToast.tsx](../../../../src/components/LeaveLoginToast.tsx)                                                                                                     | Employee leave balances, application history, preview/sandwich flow, and the one-time decision toast.                                                                    |
| [Navbar.jsx](../../../../src/components/Navbar.jsx), [Sidebar.jsx](../../../../src/components/Sidebar.jsx), [ThemeToggle.tsx](../../../../src/components/ThemeToggle.tsx), [NotificationsBell.jsx](../../../../src/components/NotificationsBell.jsx) | Application chrome. `Navbar` computes RBAC-filtered menus and hands them to [watermelon-ui/navigation-2.tsx](../../../../src/components/watermelon-ui/navigation-2.tsx). |
| [LoadingSpinner.jsx](../../../../src/components/LoadingSpinner.jsx), [LoadingFallback.jsx](../../../../src/components/LoadingFallback.jsx), [AutoRefresh.jsx](../../../../src/components/AutoRefresh.jsx)                                            | Loading surfaces and the 30-second page-load reload watchdog.                                                                                                            |
| [RichTextEditor.jsx](../../../../src/components/RichTextEditor.jsx)                                                                                                                                                                                  | Tiptap editor in `toolbar`, `bubble`, or combined variants.                                                                                                              |
| [DocumentUpload.jsx](../../../../src/components/DocumentUpload.jsx)                                                                                                                                                                                  | Entity-scoped document upload/list/delete for projects, purchase orders, and invoices.                                                                                   |
| [TodoList.jsx](../../../../src/components/TodoList.jsx)                                                                                                                                                                                              | Personal task panel backed by `/api/todos`; combines date and time into the stored due timestamp.                                                                        |
| [DonutChart.jsx](../../../../src/components/DonutChart.jsx), [InteractiveDonut.jsx](../../../../src/components/InteractiveDonut.jsx)                                                                                                                 | SVG donut and Recharts interactive donut; the interactive one disables animation under reduced motion.                                                                   |
| [PriceBreakupEditor.jsx](../../../../src/components/PriceBreakupEditor.jsx), [ManhoursCalculator.jsx](../../../../src/components/ManhoursCalculator.jsx), [MonthlySalaryPreview.jsx](../../../../src/components/MonthlySalaryPreview.jsx)            | Embedded estimate editors and the read-mostly monthly salary breakdown.                                                                                                  |
| [ProjectActivityAssignments.jsx](../../../../src/components/ProjectActivityAssignments.jsx), [ProjectActivityTab.jsx](../../../../src/components/ProjectActivityTab.jsx)                                                                             | Self-service work-period table and the manager day-wise work-log tab.                                                                                                    |
| [ProjectWorkPeriods.tsx](../../../../src/components/ProjectWorkPeriods.tsx), [WorkPeriodFields.tsx](../../../../src/components/WorkPeriodFields.tsx), [WorkPeriodTimePicker.tsx](../../../../src/components/WorkPeriodTimePicker.tsx)                | Manager work-period corrections and the shared IST field set.                                                                                                            |
| [ProjectOrdersPanel.jsx](../../../../src/components/ProjectOrdersPanel.jsx), [RBACPermissionsManager.jsx](../../../../src/components/RBACPermissionsManager.jsx), [RosterDisclosure.tsx](../../../../src/components/RosterDisclosure.tsx)            | Project order totals, legacy permission matrix, and the payroll roster caveat strip.                                                                                     |
| [Navbar.d.ts](../../../../src/components/Navbar.d.ts), [Sidebar.d.ts](../../../../src/components/Sidebar.d.ts)                                                                                                                                       | Type-only declarations for two JavaScript components.                                                                                                                    |

## Boundaries and decisions

- Authorization is client-side presentation only. `AccessGuard` uses `useSessionRBAC` and maps `resource`/`permission` strings to enum values; a super admin bypasses `can()`. The server remains authoritative.
- `AuthGate` is the fallback for a stale cookie or a route the proxy matcher missed. Its public-path list mirrors `proxy.ts`; `/signin` redirects an authenticated session to `/dashboard`.
- Page data uses `@/lib/api-client` or direct `fetch`. React Query keys and defaults live beside each feature; `providers/QueryProvider.tsx` supplies the root client.
- `EmployeeHub` is the merged employee surface (ADR-0030). It gates salary summaries and the all-user export on `payroll:read`, enables the resolve query only when that grant exists, and never embeds a salary editor.
- Work periods are IST facts. `ProjectActivityAssignments` accepts only today's date for self-service writes and rejects an end clock at or before the start. Manager work can target older weeks through `ProjectWorkPeriods`.
- `ProjectActivityTab` passes `canAssignActivity` to the dialog; the server still authorizes each assignment request.
- `RichTextEditor` stores HTML from Tiptap. Treat the value as untrusted at render time; [ADR-0012](../../../adr/0012-rich-text-trust-boundary.md) owns the trust boundary.

## Current status

- `ActivityAssignmentsSection.jsx`, `PriceBreakupEditor.jsx`, `ManhoursCalculator.jsx`, and `RBACPermissionsManager.jsx` have no current importer under `src/`.
- `MonthlySalaryPreview.jsx` is imported only by [src/lib/salary-ctc.test.ts](../../../../src/lib/salary-ctc.test.ts), not by a page.
- Treat these files as retained implementation. Their presence does not make them live entry points; confirm a current caller before extending them.

## Workarounds and traps

- `AutoRefresh` captures `isLoading` in its timeout closures. `Cancel` works because the effect re-runs on the state change; a completed `load` also disarms the reload.
- `ActivityTracker` must report App Router views from `usePathname`; `popstate` does not fire for `pushState` navigation. The close beacon must stay tied to `authenticated`.
- `ProjectActivityAssignments` reads Work Periods and legacy Daily Activity Entries from the dashboard history API. It opens on all time, appends pages, and synchronizes the IST month filter with inclusive From/To dates. Search, sorting, and totals cover the full selection, not only the loaded rows. Legacy deletes use the original entry index and revision returned by the server.
- `ActiveUsersMonitor` and the activity components poll or refetch independently. Do not assume one refresh updates both.
- `NotificationsBell` polls only for users with both `leaves:read` and `leaves:approve`. It keeps the last approval queue when the server reports `pending_error`, and an older poll must not overwrite a newer one.
- `LeaveApplications` never retries 401/403/429 responses. Sandwich acknowledgement is tied to the preview signature and resets when dates or type change.
- `InteractiveDonut` compares data and joined colour arrays itself because callers rebuild arrays inline. Its centre value is already formatted and bypasses the tooltip formatter.
- `Modal` portals to `document.body`; an ancestor with `backdrop-filter` or `transform` would otherwise trap `position: fixed`.
- `ProjectOrdersPanel` separates client order value from supplier commitments and never sums currencies or unknown values.

## Existing proof

| Test                                                                                                                                                                         | Contract it exercises                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [ActivityTracker.auth.test.tsx](../../../../src/components/ActivityTracker.auth.test.tsx), [ActivityTracker.test.jsx](../../../../src/components/ActivityTracker.test.jsx)   | Beacon sent only after authentication; no beacon on in-app navigation.                      |
| [EmployeeHub.test.tsx](../../../../src/components/EmployeeHub.test.tsx)                                                                                                      | Payroll gating, deep-linked filters, inline salary states, employee saves, linked accounts. |
| [Navbar.test.jsx](../../../../src/components/Navbar.test.jsx), [Sidebar.test.jsx](../../../../src/components/Sidebar.test.jsx)                                               | Menu filtering, project access, theme switch, mobile sheet, master links.                   |
| [NotificationsBell.test.tsx](../../../../src/components/NotificationsBell.test.tsx)                                                                                          | Approver-only polling and unread retention after a refused acknowledgement.                 |
| [ProjectActivityAssignments.test.jsx](../../../../src/components/ProjectActivityAssignments.test.jsx)                                                                        | Paged history, date filters, legacy deletes, add/edit/delete rules, field validation.       |
| [ProjectActivityTab.test.jsx](../../../../src/components/ProjectActivityTab.test.jsx), [ProjectWorkPeriods.test.tsx](../../../../src/components/ProjectWorkPeriods.test.tsx) | Assignment entry gating and manager week correction flow.                                   |

These tests identify intended contracts; their presence is not a recorded passing run. See the [verification map](../../../agents/verification-map.md).

## Related context

- [Repository map](../../README.md) for the layer map; [app guide](../app/README.md) for the pages that mount these files.
- [Coding standards](../../../../CODING_STANDARDS.md), especially client data, accessibility, and architecture-map rules.
- Feature guides: [admin/](admin/README.md), [dashboard/](dashboard/README.md), [employees/](employees/README.md), [leads/](leads/README.md), [payroll/](payroll/README.md), [permissions/](permissions/README.md), [projects/](projects/README.md), [providers/](providers/README.md), [reports/](reports/README.md), [salary-profiles/](salary-profiles/README.md), [tickets/](tickets/README.md), [ui/](ui/README.md), [watermelon-ui/](watermelon-ui/README.md).
