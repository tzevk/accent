# src/app/admin/tickets

**Scope:** the current ticket-management screen and a tracked historical backup.

The current page is a management view over employee support tickets, not the employee submission form.
Statuses, priorities, and department routing are shared with the other ticket surfaces.

## Files

| File                                                                       | Status                        |
| -------------------------------------------------------------------------- | ----------------------------- |
| [page.jsx](../../../../../../src/app/admin/tickets/page.jsx)               | Current route.                |
| [page.jsx.backup](../../../../../../src/app/admin/tickets/page.jsx.backup) | Historical copy; not a route. |

## Current behaviour

- `GET /api/tickets?all=true` lists all tickets; status, priority, and `ticket_department_id` narrow the query.
- Status labels come from `TICKET_STATUSES` in `src/lib/tickets/constants`; only badge colors and icons are local.
- The department filter keeps a selected id even when that department disappears from the selectable list, because the API already filters by id and clearing it would drop rows.
- Super admins fetch `/api/ticket-departments?all=true` and can filter disabled departments or departments with no responsible role. Other users only see the selectable catalog.
- `TicketDepartmentSettings` is rendered for super admins only.
- A ticket opens `GET /api/tickets/{id}`. The modal uses the server's `can_update_status` and `can_reassign` flags instead of re-deriving authority.
- Status changes PUT `{ id, status, resolution_notes? }` to `/api/tickets`. Resolved and closed ask for resolution notes through `prompt`.
- Reassign PUTs `{ id, ticket_department_id }`; every active member of the new department's role is notified, and the previous team loses access according to the UI copy.
- Comments POST to `/api/tickets/{id}` with `{ comment }`; the comment box is hidden for closed tickets.
- Search is client-side over subject, number, description, user name, and department.

## Historical backup

The backup implements an older model:

- Categories (`payroll`, `leave`, `policy`, `confidential`, `access_cards`, `seating`, `maintenance`, `general_request`) with fixed routing to HR or Admin.
- Priorities including `urgent`.
- Six statuses: `new`, `under_review`, `in_progress`, `waiting_for_employee`, `resolved`, `closed`.
- Single-user assignment through `assigned_to`, with an all-users select.
- Direct `fetch` calls and `alert()` feedback instead of React Query and toasts.
- No department settings, no server-provided capability flags, no super-admin catalog.

Do not restore it as a fallback. The current API no longer exposes the old assignment and category contract, and the backup would misrepresent permissions.

## Workarounds and traps

- The page itself does not check the session role. The API is the boundary; the super-admin branch only controls extra catalog and settings visibility.
- `isSuperAdmin` accepts `true`, `1`, and `'1'` in the current page; the backup did not.
- Status badges use shared enum values but local colors; changing an enum value can leave an unstyled or missing badge.
- The department filter sends the raw selected id even when the row's department is now unavailable; this is deliberate.
- The modal keeps its own `modalError`; a refresh failure leaves the previously loaded ticket visible with the error.
- Comments are disabled only by ticket status; the server still decides whether the actor may comment.

## Related context

- [Admin shell](../README.md), [tickets API](../../api/tickets.md), and [employee ticket route](../../tickets/README.md).
- [Ticket constants and department settings](../../../components/README.md).
