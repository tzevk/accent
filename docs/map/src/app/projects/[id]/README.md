# src/app/projects/[id]

**Scope:** the read-only project workspace. The edit workspace and cost-budget page are separate child routes.

## Purpose

Show one project through the tabs the actor may read. The page has two layouts:

- A full project workspace when the actor can read `project_details`.
- An employee workspace when `rights.sections.project_details.read` is false. It exposes the fixed employee section subset plus any financial area granted to that actor.

Both layouts read authority from the server's `rights` payload. The page never grants edit authority. An External Team Member's participation does not satisfy `canOpen`, so external-only membership never renders this workspace or its tabs.

## Entry points

- [page.jsx](../../../../../../src/app/projects/%5Bid%5D/page.jsx) is the route. It loads `GET /api/projects/[id]` through SWR.
- [page.test.tsx](../../../../../../src/app/projects/%5Bid%5D/page.test.tsx) covers the employee subset, read-only panels, financial gates, and denial states.
- [Edit workspace](edit/README.md) owns changes.
- [Cost budgets](cost-budgets/README.md) owns approved budget administration.

## Tab composition

The page imports the shared [tab registry](../../../../../../src/lib/project-tabs.js) and the same 19 ids used by edit. Visibility is filtered by rights, not by the old global permission checks.

| Actor              | Tabs                                                                                                                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full workspace     | Every registry tab whose section appears in `rights.readableSections`, plus each financial tab whose area is true in `rights.financialAreas`.                                                                                                                                    |
| Employee workspace | The exact employee set `scope`, `project_schedule`, `project_team`, `documents_received`, `documents_issued`, `upload_documents`, `assumption`, `discussion`, `query_log`, `lessons_learnt`, filtered by `readableSections`; then any financial tab allowed by `financialAreas`. |

A financial tab is visible only because `rights.financialAreas` grants it. A client permission call is not the deciding input. The page still uses the old `PROJECT_TABS` order and labels.

`?tab=<id>` is a deliberate deep link. Legacy ids are resolved through `TAB_ALIASES` before use. The URL choice survives the session-driven workspace flip; without a URL tab, a full workspace defaults to `project_details` and an employee workspace defaults to `scope`. Arrow keys, Home, and End move focus between tabs with a roving tab index.

## Read-only panels

| Tab                                   | What the view renders                                                                                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project Details                       | Basic project fields plus a deliverables section. Deliverables fall back to `project_schedule`, `input_document`, `list_of_deliverables`, kickoff, and in-house text when no dedicated deliverables field exists. |
| Meeting                               | Kickoff and internal meetings from `kickoff_meetings_list` and `internal_meetings_list`, including MOM links.                                                                                                     |
| Scope                                 | Sanitized original scope and newline-separated additional scope.                                                                                                                                                  |
| Input Document                        | Input documents merged from `documents_received_list` and `input_documents_list`, falling back to `input_document`.                                                                                               |
| Deliverables                          | A 15-column register; legacy row keys are normalized before display.                                                                                                                                              |
| Progress Measurement                  | Handover rows from `project_handover_list`.                                                                                                                                                                       |
| Project Manhours                      | The same fiscal-year columns as edit, with no inputs.                                                                                                                                                             |
| Query Log, Assumption, Lessons Learnt | Card lists from their project JSON columns.                                                                                                                                                                       |
| Schedule                              | Rows from `project_schedule_list`; a plain `project_schedule` string becomes one fallback row.                                                                                                                    |
| Project Activity                      | The shared `ProjectActivityTab` component, which shows day-wise work logs from `GET /api/projects/[id]/work-logs` and labels External Team Member log groups with an External badge and vendor name.              |
| Software                              | Read-only software items.                                                                                                                                                                                         |
| Discussion                            | The shared `ProjectMemberDetails` component, using the `discussion` section.                                                                                                                                      |
| Upload Documents                      | The shared `DocumentUpload` component for project documents.                                                                                                                                                      |
| Project Team                          | Manager, client, assignee, and the parsed team table with an External badge and vendor name (employee code shown as `—`) for External Team Members.                                                               |
| Quotation and Invoice                 | Placeholder panels that state the data is managed in the edit view. They do not read quotation or invoice rows.                                                                                                   |
| Purchase Order                        | The real `ProjectOrdersPanel`, backed by `/api/admin/orders`.                                                                                                                                                     |

In the employee workspace, `ProjectMemberDetails` also owns Assumption, Discussion, Query Log, and Lessons Learnt. Those sections use `/api/projects/[id]/member-details` and their own contribution endpoint; they are not the project JSON editors from edit.

## Authority and denial

- A successful response without `rights` is denied. A fetch error is shown as text; it is not rendered as an object.
- External Team Members are display data only on this workspace. They never open the page, read a tab, or manage the team from team membership.
- `canOpen` is already established by the API. The page does not add a second project-access derivation.
- Edit Project appears only when `rights.editableSections` is non-empty. Configure Activity Library is hidden in the employee workspace; the back link goes to `/user/dashboard` there.
- The cost-budget link is shown from the client check `other_expenses:read` (via `can`), not from the project rights payload. The server page repeats its own check.
- The employee workspace hides project status and description and shows no Edit Project control.

## Workarounds and traps

- The employee workspace's read-only panels contain no inputs or selects; [page.test.tsx](../../../../../../src/app/projects/%5Bid%5D/page.test.tsx) asserts this for Scope, Schedule, Project Team, Input Document, and Deliverables.
- The employee tab test expects exactly ten tabs, including Upload Documents. Older project documents that list nine are stale.
- Team display detects External from explicit `member_kind: 'external'`, a vendor account type, or a `vendor_id`; internal members keep their existing employee-code display.
- The read-only manhours panel multiplies missing employee rates as zero. The edit tab deliberately discloses a missing rate as unavailable instead. Do not treat the view's Employee Cost as proof of a complete cost when rows have no rate.
- Legacy rate inversion is normalized on read: `rate_company`/`rate_accent` become `rate_employee`/`rate_client`.
- The page still renders hidden sections for `commercial`, `activities`, `procurement`, `construction`, `risk`, and `closeout`. Those ids are absent from the canonical registry and employee subset, so the panels are unreachable. They are retained for symmetry with the older edit page.
- Documents received and input documents are merged with a description-plus-id key. Two different rows with the same description and id can collapse; a row without an id is deduplicated by `undefined`.
- The Quotation and Invoice tabs are visible placeholders, not data views. Purchase Order is the only financial tab with a live panel on this page.
- The `ProjectActivityTab` imported here is the shared work-log component, not the local activity editor in [edit/tabs](edit/tabs/README.md). The two show different data and mutation paths.

## Related context

- [Edit workspace](edit/README.md), [tab implementation](edit/tabs/README.md), and [cost budgets](cost-budgets/README.md).
- [ADR-0034](../../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md) and the [permissions design](../../../../../app/projects/permissions-design.md).
- [Project routes index](../README.md) and [repository map](../../../../README.md).
