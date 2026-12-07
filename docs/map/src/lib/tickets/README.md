# src/lib/tickets

**Scope:** ticket status vocabulary, department routing and handler authorization, and the durable Resend email outbox. The HTTP routes, cron trigger, and ticket UI live outside this folder.

## Purpose

A ticket is routed to one department, which maps to one responsible role. The department's active role members handle the ticket and receive notification email. This folder owns the recipient definition, the fresh handler check, and delivery retries.

## Entry points

| File                                                              | Context                                                                                                                |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [constants.ts](../../../../../src/lib/tickets/constants.ts)       | Client-safe status values and labels for `support_tickets.status`. Keep it free of server imports.                     |
| [departments.ts](../../../../../src/lib/tickets/departments.ts)   | Server-only catalog, recipient lookup, and handler authorization. Every function takes the caller's pooled connection. |
| [email-outbox.ts](../../../../../src/lib/tickets/email-outbox.ts) | Server-only queue and worker for routed-ticket notifications.                                                          |

## Routing and authorization

- A selectable department is live, active, mapped to an active `roles_master` row, and has at least one recipient.
- A recipient is an active, non-deleted user with a syntactically valid trimmed email. The account's role must be the department's role.
- Email validity affects notification reach only. A user with an unusable email can still handle the department's tickets.
- `listTicketDepartments(connection, true)` includes unavailable rows for super-admin configuration, with `handler_count` showing current reach.
- `canHandleTicket` re-reads the ticket, department, role, and user. A stale session role cannot grant access after reassignment.
- The recipient predicate is one SQL fragment shared by the count and the recipient query. Change both together.

## Enqueue and delivery

`enqueueTicketEmails` runs in the caller's ticket transaction.

- It validates ticket id, department id, assignment version, event type, ticket number, and payload text.
- It refuses an unknown, inactive, unmapped, or recipient-less department. The throw rolls the ticket transaction back.
- It snapshots one outbox row per recipient with `ON DUPLICATE KEY UPDATE id = id`, so replaying the same assignment event is idempotent without swallowing unrelated insert errors.

`processTicketEmailOutbox` is the cron worker.

1. Load configuration before touching rows. Missing `RESEND_API_KEY` or `TICKET_APP_ORIGIN` throws and leaves jobs pending.
2. Recover expired leases, then claim due jobs in a short transaction with `FOR UPDATE SKIP LOCKED`.
3. Increment `attempts` at claim time and give each row a unique lock token.
4. Revalidate live ticket, department, role, recipient membership, and recipient email immediately before sending.
5. Render and send with a stable idempotency key.
6. Write the outcome with the same lock token, so a cancellation wins over a stale worker.

## Failure policy

| Failure                                                                                | Outcome                                                                                               |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Network error, 5xx, 429, quota, auth/sender configuration, concurrent idempotency race | Transient retry with bounded exponential backoff and jitter.                                          |
| 401/403 or a known key/sender configuration code                                       | Retry, refund the claim attempt, and stop the batch so a fixed configuration can resume pending mail. |
| Validation, invalid parameter, invalid recipient, reused idempotency key, unknown id   | Terminal `failed` with `last_error`.                                                                  |
| No provider message id on an accepted request                                          | Not `sent`; retried with an error.                                                                    |
| Attempts reach `MAX_ATTEMPTS`                                                          | Terminal `failed`.                                                                                    |
| Wall-clock budget nearly spent                                                         | Release the job and untouched tail back to `pending` with attempts refunded.                          |

Jobs never become `sent` without a provider message id. The summary reports `processed`, `sent`, `retried`, `cancelled`, and `failed`.

## Workarounds and traps

- The lease is 120 seconds; one invocation's budget is 45 seconds. Keep them ordered if either changes.
- Sends are throttled to one start per 110 ms. This is below Resend's documented 10 requests/second.
- Resend idempotency keys expire after 24 hours. The database state is the primary duplicate guard; a very late lease recovery could duplicate a message.
- A reassignment after the send call cannot unsend the mail. The completion write is rejected and the row stays cancelled.
- `TICKET_APP_ORIGIN` must be HTTPS, except loopback HTTP for local verification. Embedded credentials are rejected.
- `RESEND_FROM_EMAIL` accepts `Name <address@domain>` and rejects newlines and malformed senders.
- Payload text is normalised to one line. HTML is escaped at the sink; links use the configured origin.
- Do not import `departments.ts` or `email-outbox.ts` from a client component.

## Related context

Parent guide: [src/lib](../README.md).

- [Resend ticket email setup](../../../../../docs/app/tickets/resend-setup.md) owns operator configuration.
- [Delivery webhooks and audit trail](../../../../../docs/app/tickets/delivery-audit-webhooks.md) covers delivery evidence.
- [Ticket system explanation](../../../../../docs/explanations/TICKET_SYSTEM.md) describes the wider feature.
- Consumers: [tickets route](../../../../../src/app/api/tickets/route.js), [ticket route](../../../../../src/app/api/tickets/[id]/route.js), [department routes](../../../../../src/app/api/ticket-departments/route.ts), and [cron route](../../../../../src/app/api/cron/ticket-emails/route.ts).
