# docs/explanations/

**Scope:** deeper system explanations, dated audits, retrospective change logs, and external research that informs Accent.

These documents explain how a system works or what a review found. Status lines matter: a "current reference" can still cite an older verification date, and a research note never authorizes implementation.

## Current system references

| Document                                                                                            | What it owns                                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Ticket system](../../../../docs/explanations/TICKET_SYSTEM.md)                                     | Departments, role-based handler access, status and priority values, comments, deletion, outbox email, legacy OT tickets. Last verified 2026-11-04.    |
| [RBAC permissions](../../../../docs/explanations/RBAC_PERMISSIONS_SYSTEM.md)                        | Two additive permission formats, 38 resources, central checker, session cache, proxy versus handler authorization, project-rights pointer.            |
| [Super admin setup](../../../../docs/explanations/SUPER_ADMIN_SETUP.md)                             | `is_super_admin` bypass and creation methods. Method 3 remains invalid: the user POST does not accept the flag, so promoting needs a database update. |
| [Activity daily entries](../../../../docs/explanations/activity-daily-entries.md)                   | Work Periods versus legacy `daily_entries`, canonical `work_periods`, effective daily attribution, API, overlap and two-day rules.                    |
| [SmartOffice attendance pipeline](../../../../docs/explanations/SMARTOFFICE_ATTENDANCE_PIPELINE.md) | Office-LAN SQL Server, poller, webhook, direction semantics, device inventory, mapping gaps, task-scheduler trap.                                     |
| [E2E harness removal](../../../../docs/explanations/E2E_HARNESS_REMOVAL.md)                         | Removal history, the restored minimal harness (#426), current CI layout, and the `e2e-v1` archive.                                                    |
| [Claude verification alignment](../../../../docs/explanations/CLAUDE_VERIFICATION_ALIGNMENT.md)     | Comparison with an external verification article, adopted verification practices, and deliberate non-copies.                                          |

## Dated audits and change records

| Document                                                                                | State                                                                                                                                                     |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Changes summary](../../../../docs/explanations/CHANGES_SUMMARY.md)                     | Historical 2026-03 change log for removing hard-coded user access. Later dated sections extend it.                                                        |
| [DDL and soft-delete audit](../../../../docs/explanations/DDL_AND_SOFT_DELETE_AUDIT.md) | Historical 2026-08-04 audit. Its "Knex is the single source of truth" framing predates the Drizzle migration.                                             |
| [Responsive audit](../../../../docs/explanations/RESPONSIVE_AUDIT.md)                   | Historical February 2026 audit. Some findings are marked fixed; duplicate Navbar/Sidebar and the Messages layout were still open at the 2026-10-06 check. |

## Research notes

| Document                                                                                                       | Question                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [Ticket email notifications](../../../../docs/explanations/TICKET_EMAIL_NOTIFICATIONS_RESEARCH.md)             | Gmail app passwords, OAuth, provider choice, limits, and a durable outbox design.                                             |
| [Ticket email provider comparison](../../../../docs/explanations/TICKET_EMAIL_PROVIDER_COMPARISON_RESEARCH.md) | Resend, Postmark, SendGrid, Mailgun, SES, Brevo, SMTP2GO, mailboxes, and self-hosting on price and limits.                    |
| [SITManager email implementation](../../../../docs/explanations/SITMANAGER_EMAIL_IMPLEMENTATION_RESEARCH.md)   | Source review of another repository's SMTP/SES mailer. The master-only "no email" conclusion was corrected by a newer branch. |
| [Lead conversion CRM research](../../../../docs/explanations/LEAD_CONVERSION_CRM_RESEARCH.md)                  | Salesforce, HubSpot, and Zoho lead, activity, and conversion models, plus the agreed Accent workflow.                         |
| [Live monitoring research](../../../../docs/explanations/LIVE_MONITORING_OPEN_SOURCE_RESEARCH.md)              | Zulip, ActivityWatch, TanStack Query, Supabase Realtime, and Liveblocks for CRM presence.                                     |
| [Company monthly cost ERP research](../../../../docs/explanations/COMPANY_MONTHLY_COST_ERP_RESEARCH.md)        | SAP, Dynamics 365, ERPNext, and Odoo budget, commitment, variance, and exception patterns.                                    |
| [Development testing speed](../../../../docs/explanations/DEVELOPMENT_TESTING_SPEED_RESEARCH.md)               | Retrospective on slow browser and verification loops; recommends focused local checks and CI browser runs.                    |
| [Next.js testing case study](../../../../docs/explanations/NEXTJS_TESTING_CASE_STUDY.md)                       | How the Next.js repository separates scoped local runs from broad CI.                                                         |
| [Twenty testing adoption](../../../../docs/explanations/TWENTY_TESTING_ADOPTION.md)                            | Twenty's layered test architecture and the native-tool adaptation Accent adopted.                                             |

## Boundaries and traps

- A "current reference" is current for its stated verification date. Re-read the cited source before changing behavior.
- Research notes propose; they do not decide. The owning ADR or standards document remains authoritative.
- [RBAC](../../../../docs/explanations/RBAC_PERMISSIONS_SYSTEM.md) permissions are additive across flat and nested formats. A super admin bypasses both. The 60-second cache bounds revocation, not a permission cookie.
- Hierarchy defaults apply at login only when a role has no explicit permissions. They are not re-derived on every request.
- Work Periods are canonical and split at IST midnight. Legacy `daily_entries` keep their recorded duration and never gain guessed endpoints.
- The assignment `qty_completed` and `actual_hours` columns can drift from `daily_entries`. Readers use effective entries, not the stale aggregate.
- SmartOffice `Direction` is always `"in"` and `AttDirection` is blank on current devices. The Attendance Report is direction-agnostic; the employee grid infers direction for its own In/Out columns. Do not merge the two rules.
- Response targets, fixture rows, and star counts in research notes are evidence from a date, not current facts.
- The E2E removal document carries both history and restoration. Its "removed" paragraphs describe 2026-10-10; the restored harness and current CI are live.
- `TICKET_SYSTEM.md` still names `migrations/20261104100000...`; the active file is under `drizzle/history/`.

## Related context

- [Documentation index](../../../README.md) groups these explanations by task.
- [ADR index](../adr/README.md) owns accepted decisions and amendments.
- [Application docs](../app/README.md) own operator procedures and feature contracts.
- [Repository map](../../README.md) locates the source these notes describe.
- [Verification map](../../../agents/verification-map.md) owns maintained proof, not research claims.
