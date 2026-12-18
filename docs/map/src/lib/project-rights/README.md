# src/lib/project-rights

**Scope:** project workspace access, section read/edit rights, the shared Project Lead policy, commercial field protection, team operations, and section-scoped saves.

The policy is relationship-derived and explicit grants are additive.
Membership opens the workspace; Project Lead adds a shared work-editing policy; explicit project grants add authority with a scope.
Financial documents and commercial amounts keep their own permissions.
The accepted decision is [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md); the section matrix and acceptance scenarios live in the [project permissions design](../../../../../docs/app/projects/permissions-design.md).

## Files

| Concern                      | Files                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vocabulary and payload shape | [`sections.ts`](../../../../../src/lib/project-rights/sections.ts), [`permission-config.ts`](../../../../../src/lib/project-rights/permission-config.ts)                                                                                                                                                                                                                                                  |
| Roles                        | [`team-roles.ts`](../../../../../src/lib/project-rights/team-roles.ts)                                                                                                                                                                                                                                                                                                                                    |
| Grant parsing                | [`grants.ts`](../../../../../src/lib/project-rights/grants.ts)                                                                                                                                                                                                                                                                                                                                            |
| Shared lead policy           | [`lead-policy.ts`](../../../../../src/lib/project-rights/lead-policy.ts)                                                                                                                                                                                                                                                                                                                                  |
| Rights decision              | [`policy.ts`](../../../../../src/lib/project-rights/policy.ts)                                                                                                                                                                                                                                                                                                                                            |
| Read filtering               | [`serialize.ts`](../../../../../src/lib/project-rights/serialize.ts)                                                                                                                                                                                                                                                                                                                                      |
| Write validation             | [`writes.ts`](../../../../../src/lib/project-rights/writes.ts), [`section-save.ts`](../../../../../src/lib/project-rights/section-save.ts)                                                                                                                                                                                                                                                                |
| Team operations              | [`team.ts`](../../../../../src/lib/project-rights/team.ts)                                                                                                                                                                                                                                                                                                                                                |
| Assignment membership        | [`assignments.ts`](../../../../../src/lib/project-rights/assignments.ts)                                                                                                                                                                                                                                                                                                                                  |
| DB-backed entry              | [`server.ts`](../../../../../src/lib/project-rights/server.ts)                                                                                                                                                                                                                                                                                                                                            |
| Read-only grant review       | [`lead-access-review.ts`](../../../../../src/lib/project-rights/lead-access-review.ts)                                                                                                                                                                                                                                                                                                                    |
| Public barrel                | [`index.ts`](../../../../../src/lib/project-rights/index.ts)                                                                                                                                                                                                                                                                                                                                              |
| Tests and migration checks   | `assignments.test.ts`, `grants.test.ts`, `lead-access-review.test.ts`, `lead-policy.test.ts`, `lead-policy-server.test.ts`, `lead-policy-migration.test.ts`, `permission-config.test.ts`, `permission-scopes-migration.test.ts`, `policy.test.ts`, `section-save.test.ts`, `sections.test.ts`, `serialize.test.ts`, `team-role-migration.test.ts`, `team-roles.test.ts`, `team.test.ts`, `writes.test.ts` |

## Rights model

- Workspace entry: super admin, team membership, Project Lead, or any scoped project action that covers the actor.
- Project actions: `read`, `update`, `assign`, `close`, `delete`, `reopen`. `create` is unscoped. Stored scopes are `led`, `assigned`, or `all`.
- A grant exists when `projects:<action>` appears in merged, direct, or role permissions, or when the enabled nested Projects module sets `crud[action]`.
- A grant without a stored scope resolves to `led`, the narrowest meaningful scope. It never defaults to `all`.
- Scopes live under `projectScopes.projects` beside `modules`, so they survive `stripDisabledModules`.
- Lead rights: every work section is `hidden`, `view`, or `edit` under one stored policy for all projects. The default is `edit` for every section.
- Ordinary member baseline: ten readable sections. A lead's policy can hide a section from the lead. A non-lead member keeps the baseline.
- Explicit section grants are additive. A readable section needs no update action. An explicit editable section still needs the `update` action in scope.
- Team management comes from `assign` scope, lead status, or super admin. Changing the lead designation uses the same authority.
- Activity assignment needs `assign` scope, `update` scope, super admin, or a lead whose policy keeps `project_activity` editable.
- Clearing the final lead needs `assign` scope or super admin. Lead-only authority must name a replacement.
- Commercial columns are protected separately from all work sections. They are returned only with an explicit field permission.
- Legacy manhours wages (`rate_employee`, pre-rename `rate_company`, `salary_type`, and a month-grouped entry's bare `rate` inside `project_manhours_list`) are payroll data, not section data. `rights.payroll.read` (`payroll:read`) decides whether stored wages appear at all; `rights.payroll.update` (`payroll:update`) decides who may change them. The two are independent and neither is implied by a project grant, lead status, or the other action.
- Financial document areas (`quotation`, `purchase_order`, `invoice`) are carried in the rights object. They do not open the workspace and do not reveal commercial amounts.

## Section and write boundaries

`WORK_SECTION_IDS` defines sixteen work sections plus the protected `commercial` pseudo-section.
Each section owns display columns, direct write columns, and JSON/list columns.
`project_team`, `discussion`, and `upload_documents` are `sub_resource` sections; a project-row save cannot write them.
`SECTION_COLUMNS` unions display and write columns, so a readable section exposes every field it owns.
`PROTECTED_COMMERCIAL_COLUMNS` never appears in a work-section write definition.
`writes.ts` rejects the whole save on an unknown section, an unknown field, an empty payload, or a protected column outside `section: 'commercial'`.
A commercial save requires edit rights for each field it names.
`section-save.ts` is the client half: it snapshots writable values, canonicalizes dates and lists, and sends only changed editable sections.

## Team and assignments

Roles are canonical: Team Member, Project Lead, Designer, Engineer, Drafter, Coordinator, QA/QC, Site Supervisor.
Only `Project Lead` grants lead authority. Any legacy or unknown role reads as `Team Member`, never as lead.
Team operations are pure functions over the stored `project_team` list. They never rewrite unrelated members.
The last-lead rule applies when the stored team has a lead and the proposed team would have none. The operation needs explicit clear authority or a named replacement who is another current member.
Assignment writes require the target to be a current team member. Matching accepts user id or email. An assignment never adds membership.

## Server edge

`requireProjectAccess` and `resolveProjectAccess` are the route entry.
A missing session is 401. Every other failure is the same generic 403 body, so project existence is not disclosed.
`findProjectRow` supports `project_id`, `id`, and `project_code` when present, using the schema cache.
`loadLeadPolicy` reads the singleton row `id = 1`. An absent row uses the default. Unreadable JSON or a malformed wrapper throws, so access fails closed rather than widening lead rights.
`financialAreasFromUser` derives document areas from `quotations:*`, `purchase_orders:*`, and `invoices:*` grants.
On failure the helper releases a connection it opened. On success it returns the connection and `ownsDb`, so the route releases it after use.

## Traps

- Do not default a missing project scope to `all`. The project model fails closed to `led`.
- Do not default a missing lead-policy section to `hidden`. The approved default is `edit`; an unconfigured section must not narrow lead access.
- Do not read a legacy role such as `Project Manager` as lead. Normalize first.
- Do not grant an explicit edit section without the `update` action in scope.
- Do not read commercial amounts through a section map or a financial-document grant.
- Do not expose legacy manhours wages through the `project_manhours_list` column allowlist: `filterProjectForRights` in `serialize.ts` deep-strips wage keys for readers without `payroll:read` (array and JSON-string shapes alike), and project-row manhours saves restore matched stored wages under lock in the `PUT` route instead of trusting the sanitized payload. A wage set or change without `payroll:update` rejects the whole save (`PROTECTED_FIELD`).
- Do not change grants from `lead-access-review.ts`. It only selects suspicious update grants.
- Do not import `server.ts` into a client policy path. `policy.ts`, `grants.ts`, `lead-policy.ts`, `sections.ts`, and `team.ts` are pure.
- The migration tests import `drizzle/history/` `up` functions and run them against execution doubles. They prove idempotency and migration policy, not a live database.

## Proof and consumers

`policy.test.ts` is the main matrix: member, lead, stranger, every scope, explicit sections, commercial, contribution, activity assignment, and one shared lead policy.
`serialize.test.ts` proves hidden columns are absent keys, not blanks.
`writes.test.ts` proves strict section writes and protected-column refusal.
`team.test.ts` proves the last-lead rule and replacement behavior.
Migration tests cover permission-scope seeding, lead-policy seeding, and team-role normalization.

Routes that consume this folder include project detail, list, team, status, activities, assign-activities, followups, documents, work logs, quotations, purchase orders, invoices, and the lead-policy admin pages.
The permission editor integrates through `src/lib/user-permission-editor.ts` and `src/server/users/permission-editor.ts`.
Identity matching comes from `src/utils/project-access.ts`; tab ids come from `src/lib/project-tabs`.
The server edge depends on `src/utils/database`, `src/utils/api-permissions`, and `src/utils/schema-cache`.
Verification rules are in [Coding standards](../../../../../CODING_STANDARDS.md).
