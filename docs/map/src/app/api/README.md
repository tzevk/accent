# src/app/api/

**Scope:** exported HTTP handlers, colocated route helpers/tests, downloads, webhooks, and self-service endpoints.

The API mixes route-owned legacy SQL with extracted domain commands and queries.
Start with the exact method and follow its guard and imports; neighboring methods can have different permissions.

## Major boundaries

| Area                                                | Context                           |
| --------------------------------------------------- | --------------------------------- |
| Administration and financial commands               | [admin/](admin/README.md)         |
| Payroll generation, runs, slips, rates, and exports | [payroll/](payroll/README.md)     |
| Projects and delivery                               | [projects/](projects/README.md)   |
| Leads and conversion                                | [leads/](leads/README.md)         |
| Proposals and quotation output                      | [proposals/](proposals/README.md) |
| Reporting, projections, and evidence downloads      | [reports/](reports/README.md)     |

## Follow the owning layer

- [Server domains](../../server/README.md) explain extracted workflows and transaction ownership.
- [Library context](../../lib/README.md) locates financial commands, project scopes, and shared domain rules.
- [Infrastructure utilities](../../utils/README.md) locates database, session, permission, and legacy calculation helpers.
- [Page context](../README.md) locates the corresponding browser consumer.

Proxy admission is not handler authorization. [Authentication and security](../../../../../CODING_STANDARDS.md#authentication-and-security) owns that requirement.
The per-method exception list belongs to [route-auth tooling](../../../scripts/README.md), not a folder-wide public label.
[Database invariants](../../../../../CODING_STANDARDS.md#database-and-data-invariants) own connection, migration, soft-delete, and query-authoring rules.

## Reading proof correctly

Colocated route tests often mock the database. They document response and permission contracts, not real SQL behavior.
Use [existing verification coverage](../../../../agents/verification-map.md) and the task's check triggers for appropriate runtime proof.
A download route can have document, deployment, and authorization constraints absent from its list-page consumer.

## Other endpoint families

These notes group sibling endpoints at their actual common folder, `src/app/api/`.

| Family                                       | Context                                       |
| -------------------------------------------- | --------------------------------------------- |
| Session, sign-in, and account identity       | [Identity endpoints](identity.md)             |
| Employees and user records                   | [People endpoints](people.md)                 |
| Roles, permissions, and access configuration | [Access endpoints](access.md)                 |
| Attendance and device ingress                | [Attendance endpoints](attendance.md)         |
| Leave applications and review                | [Leave endpoints](leaves.md)                  |
| Work Periods, sessions, logs, and summaries  | [Work-time endpoints](work-time.md)           |
| Activity and presence                        | [Activity endpoints](activity.md)             |
| Support requests and delivery                | [Ticket endpoints](tickets.md)                |
| Documents, attachments, and uploads          | [Document endpoints](documents.md)            |
| Shared resource catalogs                     | [Reference-data endpoints](reference-data.md) |
| Remaining platform resources                 | [Platform endpoints](platform.md)             |
