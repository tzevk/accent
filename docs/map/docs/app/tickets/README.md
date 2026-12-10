# docs/app/tickets/

**Scope:** ticket email delivery operations and the agreed, not implemented, delivery-confirmation design.

The setup guide is current operator documentation. The webhook document is a plan note, explicitly marked not implemented.

## Entry points

| Document                                                                                        | Status and use                                                                                                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Resend ticket email setup](../../../../../docs/app/tickets/resend-setup.md)                    | Operator guide, last verified 2026-11-04. Domain verification, environment variables, migration, department-to-role mapping, cron, outbox states, and limits. |
| [Delivery webhooks and audit trail](../../../../../docs/app/tickets/delivery-audit-webhooks.md) | Plan note, 2026-11-17. **Not implemented.** Design for `email.delivered`/bounce/complaint events, an append-only event table, and an admin delivery panel.    |

## Current behavior

- A new or reassigned routed ticket writes one `ticket_email_outbox` row per eligible recipient in the ticket's transaction. A provider failure never rolls back the ticket.
- `sent` means Resend accepted the request and returned a message id. It does not prove inbox delivery; Accent stores no delivery, bounce, complaint, or open event.
- Each row is one recipient for one routing event. Reassignment advances `assignment_version` and cancels obsolete pending alerts.
- The cron route runs one bounded batch every minute with `Authorization: Bearer <CRON_SECRET>`; a missing secret returns 503 and a wrong secret 401.
- Departments are selectable only when active, mapped to one active role, and staffed by at least one live active user with a valid email.
- No inbound mail, no attachments, no comment/status alerts, and no retroactive notification when a role member is added later.

## Boundaries and decisions

- [ADR-0014](../../../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md) owns the six-endpoint public allowlist. A Resend webhook would require updating both `src/proxy.ts` and `scripts/route-auth-allowlist.json`.
- [Local database operations](../../../../../docs/agents/local-database.md) owns the migration runner. The ticket migration is `drizzle/history/20261104100000_ticket_department_email_routing.ts`; its original filename is the stable ID.
- [Ticket system explanation](../../../../../docs/explanations/TICKET_SYSTEM.md) owns the broader ticket model and access rules.
- The outbox retry contract is in `src/lib/tickets/email-outbox.ts`; the guide describes it, but the source owns the exact codes.

## Workarounds and traps

- `accent.in` and `accent.net.in` are different domains. The observed Resend team had `accent.in`; it does not authorize `support@accent.net.in`. Do not reuse or delete it.
- Verifying the root domain proves the right to send from any address there. It does not move the support mailbox; Microsoft 365 keeps receiving replies.
- Keep the root MX, the `MS=` ownership TXT, and the Microsoft-only root SPF. Resend's SPF belongs to the `send` subdomain.
- Newer Resend domains may return two CNAMEs instead of MX + TXT. Use whichever record set the created domain shows, and leave CNAMEs DNS-only.
- The CLI login is not application configuration. Create a separate sending-only key and set it as `RESEND_API_KEY` in Vercel.
- Changing environment variables requires a redeploy. A missing key, origin, sender, or secret leaves jobs pending or makes the route return 503; it does not spend retries.
- Retry idempotency holds for Resend's 24-hour window. A manual replay after that can duplicate a send.
- The webhook plan accepts an unknown `email_id` harmlessly, rejects a tampered signature with 401, and writes one event per provider event id.
- The plan leaves complaint suppression, event retention, and automatic bounce blocking as open decisions. Do not describe them as settled.
- The repository does not perform the production migration, deploy, DNS change, key creation, or cron activation. Those steps are manual and belong to an operator.

## Related context

- [Application docs](../README.md) place this folder among the product areas.
- [Documentation index](../../../../../docs/README.md) distinguishes operator guides from plans.
- [Repository map](../../../README.md) locates ticket source, routes, and the cron handler.
