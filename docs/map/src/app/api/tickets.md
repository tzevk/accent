# src/app/api/ — tickets

**Scope:** support tickets, ticket departments and routing, the email-outbox cron worker, the notification feed, and personal todos under `src/app/api/tickets`, `ticket-departments`, `cron/ticket-emails`, `notifications`, and `todos`.

Tickets route work by department role. A ticket owner, a current member of the responsible role, and a super admin see different views. Comments, assignment, and deletion are separate capabilities.

## Entry points

| Route                               | Source                                                                                          | Contract                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT /api/tickets`         | [tickets/route.js](../../../../../src/app/api/tickets/route.js)                                 | List own or handled tickets, create in a selectable department, update status/priority/routing.     |
| `GET/POST/DELETE /api/tickets/[id]` | [tickets/[id]/route.js](../../../../../src/app/api/tickets/[id]/route.js)                       | Detail with comments and capability flags, add a comment, soft-delete a legacy ticket.              |
| `GET/POST /api/ticket-departments`  | [ticket-departments/route.ts](../../../../../src/app/api/ticket-departments/route.ts)           | Selectable catalog for any signed-in account; `?all=true` and create are super-admin configuration. |
| `PUT /api/ticket-departments/[id]`  | [ticket-departments/[id]/route.ts](../../../../../src/app/api/ticket-departments/[id]/route.ts) | Super-admin replacement of name, role, and active state.                                            |
| `GET /api/cron/ticket-emails`       | [cron/ticket-emails/route.ts](../../../../../src/app/api/cron/ticket-emails/route.ts)           | Bearer-authenticated worker for `ticket_email_outbox`; processes 20 jobs per invocation.            |
| `GET/POST /api/notifications`       | [notifications/route.js](../../../../../src/app/api/notifications/route.js)                     | Caller's feed and unread count, optional pending-leave queue, and mark-read by id.                  |
| `GET/POST/PUT/DELETE /api/todos`    | [todos/route.js](../../../../../src/app/api/todos/route.js)                                     | Per-user todo list. Every operation is scoped to the session user.                                  |

## Ticket visibility and routing

GET uses `getServerAuth`. A super admin sees all tickets only with `?all=true`. Everyone else sees:

- tickets they submitted, or
- tickets in an active department whose responsible role they currently hold.

The department membership test joins `ticket_departments`, `roles_master`, and live `users` rows. It does not trust the cached session role. Filters cover department, status, priority, and category. Ordering is priority first, then newest.

POST requires `subject`, `description`, and a positive `ticket_department_id`. The department must be selectable inside the same transaction that inserts the ticket. The route also verifies the department still has an eligible recipient.

Ticket numbers use `TKT-YYYYMM-####`. A unique index is the source of truth; a duplicate or deadlock is retried up to five times. The ticket row and its `created` email-outbox rows commit together. An `enqueueTicketEmails` validation failure becomes 400 and rolls the ticket back; a delivery-queue failure is never deferred to a later success response.

PUT locks the ticket. Owner, current handler, or super admin may proceed. Priority, individual `assigned_to`, and department changes are super-admin-only; a handler may change status. A department change increments `assignment_version`, cancels pending or processing alerts for the old department, and enqueues a `reassigned` snapshot. Re-submitting the current department is a no-op with no version bump.

`GET /api/tickets/[id]` returns `can_update_status`, `can_reassign`, and `can_handle`. Non-admins do not receive internal comments. A reply from the owner on a `pending_info` ticket moves it to `in_progress`.

DELETE is super-admin-only except for the owner of a legacy ticket that is still `open`, individually unassigned, and not routed to a department. That exception exists for tickets created before department routing. All deletes are soft.

## Department configuration

`ticket-departments` GET without `all` returns only selectable departments: active, mapped to an active role, with at least one eligible recipient. `?all=true` returns every live department plus active role options and is super-admin-only. Recipient users and emails are never returned.

POST and PUT validate a name of 1-100 characters, a positive role id or null, and boolean active state. A selected role must be active. Duplicate names return 409. PUT replaces the configuration and returns 404 for an unknown live department. This route shape matches the shared `ResourceFormModal` convention.

Routing rules live in [src/lib/tickets/departments.ts](../../../../../src/lib/tickets/departments.ts). Recipient eligibility requires a live active account with a syntactically valid email; handler eligibility does not require the email. The email rule decides both `handler_count` and notification recipients, so a role with only malformed addresses is unselectable.

## Email outbox and cron

`GET /api/cron/ticket-emails` is a public proxy path authenticated only by `Authorization: Bearer <CRON_SECRET>`. Missing configuration returns 503; wrong token 401. It processes one bounded batch through [src/lib/tickets/email-outbox.ts](../../../../../src/lib/tickets/email-outbox.ts) and reports aggregate counts.

A `TicketEmailConfigurationError` becomes 503 so a missing key, invalid origin, or bad sender is visible without burning retries. Other failures return 500 with a generic message. The worker's own comments define the batch and duration limits. [ADR-0014](../../../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md) owns the public-path boundary.

## Notifications and todos

`notifications` GET is session-scoped. It returns the newest 50 rows plus an unread count. A caller with both `leaves:read` and `leaves:approve` also gets up to 20 pending leave applications and a count. A failure in that queue sets `pending_error` but still returns the personal feed.

POST marks only the caller's rows read. It accepts an array of positive integer ids, deduplicates, and caps at 200. Rows already read or owned by someone else are untouched.

`todos` is a simple per-user store. GET excludes completed rows unless `show_completed=true` or a status filter is supplied. PUT verifies ownership, sets `completed_at` when status becomes `completed`, and clears it otherwise. DELETE is hard and ownership-scoped.

## Workarounds and traps

Ticket handlers read current role membership from the database on every request. Do not replace `canHandleTicket` with a session-role check; a role changed mid-session must lose access immediately.

The ticket POST retry loop catches only ticket-number duplicates and InnoDB deadlocks. Other errors, including outbox validation, escape and roll back.

`activity-assignments` POST also creates a support ticket for OT approval. It probes the `category` enum for a compatible value because ticket categories differ from the fixed ticket route list. See [work-time](work-time.md).

`ticket-departments/[id]` has no `DELETE`. Deactivation is the supported removal path. The collection route has no `PUT`; updates are item-shaped.

`notifications` GET uses a literal `LIMIT 50` and a subquery count. It does not paginate. The pending-leave queue is a convenience read for approvers, not the leave review API.

`todos` GET uses `db.end()` rather than `release()`. Treat that as an existing connection inconsistency.

## Proof

[ticket soft-delete tests](../../../../../src/app/api/tickets/soft-delete.test.ts) cover required departments, selectable-department validation, transactional creation, outbox failure rollback, routing forgery denial, handler status updates, legacy owner deletion, routed-ticket deletion denial, malformed attachments, and capability flags. Department and cron routes have no colocated route tests in this slice; use the [existing verification coverage](../../../../agents/verification-map.md).

## Related context

- [Identity](identity.md) owns session and account state used by routing.
- [Access](access.md) owns roles and permission changes.
- [Documents](documents.md) owns comment attachment storage; the ticket routes store attachment JSON only.
- [Coding standards](../../../../../CODING_STANDARDS.md#database-and-data-invariants) own transaction and connection rules.
