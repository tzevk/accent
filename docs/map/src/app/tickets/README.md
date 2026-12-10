# src/app/tickets

**Scope:** the employee-facing support ticket list, create page, detail page, and four tracked historical backups. The admin queue is a separate `/admin/tickets` route.

## Purpose

Submit a ticket to a responsible department, then follow its status, comments, attachment, and resolution from one detail page.

## Entry points

| File                                                                      | Role                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [page.jsx](../../../../../src/app/tickets/page.jsx)                       | Server-filtered ticket list, local search, status/priority/department filters. |
| [new/page.jsx](../../../../../src/app/tickets/new/page.jsx)               | Department-dependent create form; blocks submit until departments load.        |
| [detail page](../../../../../src/app/tickets/[id]/page.jsx)               | Ticket detail, capability-gated status/reply controls.                         |
| [page.jsx.backup](../../../../../src/app/tickets/page.jsx.backup)         | Historical modal-based technical-issue list.                                   |
| [page.jsx.backup2](../../../../../src/app/tickets/page.jsx.backup2)       | Older category-routed list with stats cards.                                   |
| [new/page.jsx.backup](../../../../../src/app/tickets/new/page.jsx.backup) | Historical category-routed create form.                                        |
| [detail backup](../../../../../src/app/tickets/[id]/page.jsx.backup)      | Historical category-routed detail/thread.                                      |

## Current behavior

- List filters status, priority, and `ticket_department_id` through `GET /api/tickets`; search is local. Department options come from `GET /api/ticket-departments` with a 60-second stale time. The page has no client RBAC gate and does no client visibility filtering; the API is the visibility boundary.
- Create requires a responsible department. Submit is blocked while departments are loading, when the list fails, or when no department exists. The chosen department's role and handler count are shown, and the help text states that the email alert carries the ticket number, subject, priority, and a secure link, not the description or attachments.
- `POST /api/tickets` returns the new id; the page navigates to `/tickets/:id`.
- Detail reads `GET /api/tickets/:id` with `staleTime: 0`, focus refetch, and no retry. It renders description, attachment URL, resolution, routing boxes, comments, and timestamps.
- `ticket.can_update_status` gates both the status form and the reply form. `ticket.can_reassign` gates the internal-note checkbox. The server decides who may reassign and who may see internal notes.
- Status updates use `PUT /api/tickets` with the id and new status; resolution notes are sent only when present and only for `resolved`/`closed`.
- Comments post to `/api/tickets/:id` with `{ comment, is_internal }`. A closed ticket shows no reply form.
- Labels come from [TICKET_STATUSES](../../../../../src/lib/tickets/constants.ts). `critical` is displayed as “Urgent”.

## Workarounds and traps

- The UI labels the internal note as “Only super-admins”, but the control is keyed to `can_reassign`. Treat the server capability as the real rule.
- “Support” styling on a comment is inferred from `comment.user_id !== ticket.user_id`, not from an explicit admin flag. The backup detail page had the same heuristic.
- Resolution notes are optional on resolve/close; a resolved ticket may show no resolution block.
- The create form accepts an attachment URL only; there is no upload control.
- The four `.backup*` files are not routes. They use older categories, statuses, `title`/`screenshots` fields, modal flows, and category-based HR/Admin routing. They are evidence of prior behavior, not alternate implementations.

## Related context

- [Root shell](../shell.md), [API boundary](../api/README.md), [ticket system explanation](../../../../../docs/explanations/TICKET_SYSTEM.md).
- [Sidebar](../../../../../src/components/Sidebar.jsx) links `/tickets` for employees and `/admin/tickets` for admins.
