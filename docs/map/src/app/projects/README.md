# src/app/projects

**Scope:** the project list, project creation, the project detail workspace, the edit workspace, project cost-budget administration, and their colocated tests. Historical files are identified as such.

This route family is the entry to the project workspace. It composes views from shared project components and keeps project authority on the server. The list page is not a permission authority: each row carries the rights resolved for that project.

## Entry points

| Path                                                                                         | Role                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/projects/page.jsx)                                         | Project list with list, calendar, board, and legacy planning/documentation/meetings panels. Loads `/api/projects/list` and acts through per-row rights. |
| [page.test.tsx](../../../../../src/app/projects/page.test.tsx)                               | Proves the lifecycle and workspace-entry affordances.                                                                                                   |
| [page.old2.jsx](../../../../../src/app/projects/page.old2.jsx)                               | Historical backup of an older list page. It is not a Next.js route and is not an alternative entry point.                                               |
| [new/page.jsx](../../../../../src/app/projects/new/page.jsx)                                 | Create-project form. Posts to `/api/projects`; on success opens the new project in edit mode.                                                           |
| [layout.jsx](../../../../../src/app/projects/layout.jsx)                                     | Pass-through layout. Session admission is elsewhere in the request pipeline.                                                                            |
| [[id]/page.jsx](../../../../../src/app/projects/%5Bid%5D/page.jsx)                           | Read-only project workspace. See the [detail guide](%5Bid%5D/README.md).                                                                                |
| [[id]/edit/page.jsx](../../../../../src/app/projects/%5Bid%5D/edit/page.jsx)                 | Edit workspace entry. See the [edit guide](%5Bid%5D/edit/README.md).                                                                                    |
| [[id]/cost-budgets/page.tsx](../../../../../src/app/projects/%5Bid%5D/cost-budgets/page.tsx) | Server-gated cost-budget page. See the [cost-budget guide](%5Bid%5D/cost-budgets/README.md).                                                            |

## Authority map

| Entry          | Data source                                     | Visible authority                                                                              | Write authority                                                                                                                             |
| -------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Project list   | `GET /api/projects/list`                        | Each row's `rights.canOpen` and `rights.editableSections`                                      | Per-row `rights.canPerform` for delete, close, and reopen; `rights.sections.project_details.edit` for project-code edits and board dragging |
| Project detail | `GET /api/projects/[id]`                        | `rights.readableSections`, `rights.financialAreas`, and `rights.sections.project_details.read` | None on this page; it is read-only                                                                                                          |
| Project edit   | `GET /api/projects/[id]/detail`                 | `rights.canOpen`, `rights.readableSections`, financial areas                                   | `rights.editableSections`, `rights.canManageTeam`, and section field permissions                                                            |
| Cost budgets   | Server query plus `GET /api/admin/cost-budgets` | `other_expenses:read`                                                                          | `other_expenses:update` and `other_expenses:approve`                                                                                        |

The pages do not re-derive project authority from global `can()` results where a server rights payload exists. The list page is the exception for its own row actions: it consumes the rights returned beside each row.

External Team Members are not workspace viewers. Their membership sets `rights.canParticipate` but not `rights.canOpen`, so the list API omits those projects and the detail/edit routes stay closed. Internal viewers see External Team Members in the team display with an External badge and vendor name. The edit workspace manages external membership through the Project Team tab; see the [edit guide](%5Bid%5D/edit/README.md).

## List page behaviour

- The list defaults to active projects. A project whose status contains `complet` is hidden unless the status filter is set; the Completed stat card toggles the `completed` filter and switches to the list.
- The Active Projects stat and Total Budget exclude completed projects. The Completed stat counts them. Search matches project name, company name, and client name.
- Sorting covers project code, name, client, start/target date, and budget. Estimated Cost is calculated from `cost_breakup` and is not sortable.
- The inline project-code editor is available only with `rights.sections.project_details.edit`. It sends a section payload to `PUT /api/projects/[key]`.
- View requires `rights.canOpen`. Edit requires a non-empty `rights.editableSections`. Delete, close, and reopen each require their own `canPerform` grant.
- Close sends `PUT /api/projects/[key]/status` with `{ status: 'completed' }`. Reopen sends `{ status: 'active' }`, not the status that preceded completion.
- Board columns are `NEW`, `planning`, `in-progress`, `on-hold`, `completed`, and `cancelled`. A move into a completed status needs the close grant; a move out of a completed status needs the reopen grant; every other move needs project-details edit.
- The board only makes a card draggable when the row has project-details edit. A user who holds close or reopen without project-details edit therefore gets the close/reopen buttons but cannot drag that card.
- On a failed drag update, the row status is restored but the local board order is not. Refresh the list to recover the order.

## Creation and layout

[new/page.jsx](../../../../../src/app/projects/new/page.jsx) reads an optional `date` query parameter and prefills the start and end dates. It fetches companies from `/api/companies`, requires a project name in the client, and posts the core project fields. The form also shows Project Schedule, Input Document, List of Deliverables, Kickoff Meeting, and In House Meeting fields, but those five values are not included in the POST payload. The created project opens at `/projects/<id>/edit`.

[layout.jsx](../../../../../src/app/projects/layout.jsx) only returns its children. Its comment describes authentication as middleware work; the current repository uses the request proxy and per-route authorization, so do not infer a page-local redirect from this layout.

## Historical list page

[page.old2.jsx](../../../../../src/app/projects/page.old2.jsx) is a tracked historical copy. It differs from the current page in ways that matter if someone mistakes it for a fallback:

- It loads `/api/projects`, not `/api/projects/list`, and has no row-rights model.
- It deletes through `DELETE /api/projects?id=<id>`; the current page deletes through `DELETE /api/projects/<key>`.
- It persists board status through `PUT /api/projects/<id>`; the current page uses the dedicated status route.
- It has no close/reopen actions, no inline project-code editor, and no project-rights gates on view, edit, or delete.
- Its list includes completed projects by default, and its stats count them in the active total and budget.
- Its planning, documentation, and meetings tabs are the same legacy shells now present in the current page.

Do not restore this file as a route. Use the current list page and its tests as the runtime contract.

## Workarounds and traps

- The list page's planning panel loads project documents for a selected project from `/api/project-docs`; it is a separate view, not the project's Planning tab. The documentation and meetings "View Details" buttons have no action.
- The project-code save is optimistic. `fetchJSON` throws on a non-OK or `success: false` response, and the catch restores the previous code. The save itself ignores the successful response body.
- Filtering for a completed status is the only way the list reveals completed rows. Clearing the filter hides them again.
- The list page calls `refreshSession()` on mount before loading projects. A stale session is not a reason to add a second permission check inside the page.
- The tests in [page.test.tsx](../../../../../src/app/projects/page.test.tsx) pin the per-row lifecycle gates, the inline code editor gate, and the board drop refusals.

## Related context

- [Project detail workspace](%5Bid%5D/README.md), [edit workspace](%5Bid%5D/edit/README.md), and [cost budgets](%5Bid%5D/cost-budgets/README.md).
- [ADR-0034: project membership, lead policy, and explicit scopes](../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md), ADR-0042: External Team Members, and the [permissions design](../../../../app/projects/permissions-design.md).
- [Repository map](../../../README.md), [app routes](../README.md), and [coding standards](../../../../../CODING_STANDARDS.md).
