# src/app/leads

**Scope:** the Leads workspace: list and queues, the canonical detail workspace, the standalone create page, the old edit redirect, and their tests. API handlers live under [src/app/api/leads](../../../../../src/app/api/leads).

## Purpose

Work Leads through actionable queues, keep one canonical detail screen for stage, owner, activity, and conversion, and hand a qualified Lead to a Proposal.

## Entry points

| File                                                             | Role                                                                                                                 |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [page.tsx](../../../../../src/app/leads/page.tsx)                | Queue list, counters, filters, import, pagination, delete, conversion.                                               |
| [detail page.tsx](../../../../../src/app/leads/[id]/page.tsx)    | Canonical Lead workspace: stage control, inline details editor, review, activity, timeline, owner, conversion.       |
| [new/page.tsx](../../../../../src/app/leads/new/page.tsx)        | Standalone create page; reuses the shared create form.                                                               |
| [edit redirect](../../../../../src/app/leads/[id]/edit/page.tsx) | Server redirect to `/leads/:id?edit=details`.                                                                        |
| [layout.jsx](../../../../../src/app/leads/layout.jsx)            | Pass-through layout.                                                                                                 |
| [detail test](../../../../../src/app/leads/[id]/page.test.tsx)   | Proves the stage control and inline editor coexist, the query entry opens the editor, and Cancel/Save restore focus. |

## List behavior

- The queue vocabulary comes from [lead-queues.ts](../../../../../src/lib/lead-queues.ts): `all`, `my_leads`, `unassigned`, `due_today`, `overdue`, `untouched`, `no_next_action`. Queue tabs implement the ARIA tabs pattern with arrow/Home/End keys.
- `useLeadList` calls `GET /api/leads/list` with page, limit 20, sort, queue, due filter, search, stage, owner, review, and city. Counters come from the response stats, so they describe the whole filtered set, not the current page.
- Search is debounced 350 ms; the local search box filters only the loaded page. `Needs review` is a server filter (`review=1`).
- Only `leads:read` users see the page. Create, update, delete, import, assign, and convert are separate rights. Convert needs lead update, lead convert, and proposal create; the server checks the same three.
- Import appears only with both `leads:import` and `leads:create`. Delete is a confirm then `DELETE /api/leads/:id`.
- A listed Lead links to its detail; the edit pencil goes to `/leads/:id?edit=details`. A canonical Proposal link opens `/proposals/:id`.

## Canonical detail workspace

- One route owns the Lead. `?edit=details` opens `LeadDetailsEditor` inline; `router.replace` keeps the URL and the editor state in sync. Save/Cancel close the editor and return focus to “Edit details”.
- The stage control stays outside the editor and remains enabled while a dirty details draft is open. Stage changes save through their own endpoint and never include the draft.
- The details editor sends only edited fields; the page test asserts it does not send `enquiry_status`, `owner_user_id`, or `follow_up_date`.
- `LegacyReviewPanel`, `DuplicateReview`, `OwnershipHistory`, `LeadTimeline`, and the canonical Proposal progress panel are separate components.
- A converted Lead does not offer the Lead activity form; further work belongs to the linked Proposal.
- Delete confirms, calls `DELETE /api/leads/:id`, invalidates the Lead queries, and returns to the list.

## Workarounds and traps

- The page reads route params with React's `use(params)` / `use(searchParams)`; both are promises. Creating the promises inside the component would suspend forever.
- `canReviewProposal` needs Lead update plus Proposal read; it is not the same right as conversion.
- `useLeadOwners` is enabled only with `leads:assign`; the company directory is fetched only on the add tab.
- Legacy stages and owners are displayed with amber “Legacy”/“Needs review” markers; this page does not rewrite them.
- [globals.css](../../../../../src/app/globals.css) contains `.nav-forward` / `.nav-back` view-transition styles, but no current Leads file attaches `transitionTypes`; the animation is inactive.

## Related context

- [Proposals](../proposals/README.md), [company](../company/README.md), [Lead queries](../../../../../src/components/leads/queries.ts), [Lead types](../../../../../src/components/leads/types.ts).
- [ADR-0031](../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0032](../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md), [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md).
