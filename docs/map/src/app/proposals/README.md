# src/app/proposals

**Scope:** the Proposal list page and the folder map for the detail and edit workspaces. HTTP handlers live under [src/app/api/proposals](../../../../../src/app/api/proposals).

## Purpose

Browse proposals, search and filter them, export the set as PDF, open the document or editor, convert to a project, and delete.

## Entry points

| File                                                  | Role                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/proposals/page.jsx) | List, stats, search/status filter, PDF export, convert, delete.                 |
| [detail guide]([id]/README.md)                        | Read-only proposal detail, document generator, versions, approvals, follow-ups. |
| [editor guide]([id]/edit/README.md)                   | Multi-tab proposal editor and revisioned quotation workflow.                    |

## Boundaries and decisions

- The page requires `proposals:read`. It has no `AccessGuard`; it renders its own denial screen and only hides Convert behind `proposals:convert`.
- Data comes from the optimized `GET /api/proposals/list`. Rows may carry either `proposal_title`/`title`, `client_name`/`client`, and `proposal_id`/`proposal_number`; the page tolerates both shapes.
- Search and status filters are client-side over the loaded list. There is no server pagination in the page, even though the markup renders a pager.
- `Export All PDF` fetches `/api/proposals/pdf?all=true`, reads the filename from `Content-Disposition`, and downloads the blob. Success uses a hand-built DOM toast, not the app Toaster.
- Convert posts `{ start_date: today, budget: proposal.value }` to `POST /api/proposals/:id`, marks the row converted, and routes to `/projects/:targetId/edit` when the response supplies an id.
- Delete confirms, calls `DELETE /api/proposals/:id`, removes the row locally, and alerts.

## Workarounds and traps

- The Import button has no click handler; it is a visual placeholder, not an implemented import.
- The previous/next pagination buttons have no handlers showing the full filtered list; the “Showing 1 to N” text is static.
- Edit and Delete controls are shown to every viewer, not only `proposals:update` or `proposals:delete` holders; the server remains the authorization boundary.
- A conversion that returns no project id leaves the proposal marked converted and asks the user to open the Projects list.
- There is no test file for this list page.

## Related context

- [Leads](../leads/README.md) create proposals through the conversion action; [projects](../../../../../src/app/projects) receives the converted record.
- [ADR-0031](../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0035](../../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md).
