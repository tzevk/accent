# src/app/api/leads/

**Scope:** the authenticated Lead HTTP surface and its thin delegation to the Lead domain modules.

These handlers authorize the request, parse the path and body, and delegate every workflow decision. They own no Lead SQL, stage rule, ownership rule, or conversion step. The domain modules under [`src/server/leads/`](../../../../../../src/server/leads/) own those rules.

## Entry points

| Route                                                                                                                                                                                                   | Use                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `GET`/`POST` [`/api/leads`](../../../../../../src/app/api/leads/route.ts)                                                                                                                               | Workspace list with queues/counters, or create one Lead.          |
| `GET` [`/api/leads/list`](../../../../../../src/app/api/leads/list/route.ts)                                                                                                                            | The same list query plus `_meta.queryTimeMs`.                     |
| `GET` [`/api/leads/owners`](../../../../../../src/app/api/leads/owners/route.ts)                                                                                                                        | Active-user assignment directory.                                 |
| `GET` [`/api/leads/work`](../../../../../../src/app/api/leads/work/route.ts)                                                                                                                            | Outstanding scheduled work, soonest first; only `scope=upcoming`. |
| `POST` [`/api/leads/import`](../../../../../../src/app/api/leads/import/route.ts)                                                                                                                       | Multipart CSV intake.                                             |
| `GET`/`PUT`/`DELETE` [`/api/leads/[id]`](../../../../../../src/app/api/leads/%5Bid%5D/route.ts)                                                                                                         | Detail, partial edit, soft delete.                                |
| `POST` [`/api/leads/[id]/stage`](../../../../../../src/app/api/leads/%5Bid%5D/stage/route.ts)                                                                                                           | Qualify, Nurture, Disqualify, or Reopen.                          |
| `POST` [`/api/leads/[id]/activities`](../../../../../../src/app/api/leads/%5Bid%5D/activities/route.ts)                                                                                                 | Record one manual activity and optional next action.              |
| `GET`/`POST` [`/api/leads/[id]/activities/[activityId]/corrections`](../../../../../../src/app/api/leads/%5Bid%5D/activities/%5BactivityId%5D/corrections/route.ts)                                     | Read correction state or append one correction.                   |
| `POST` [`/api/leads/[id]/tasks`](../../../../../../src/app/api/leads/%5Bid%5D/tasks/route.ts), `PATCH` [`.../tasks/[taskId]`](../../../../../../src/app/api/leads/%5Bid%5D/tasks/%5BtaskId%5D/route.ts) | Schedule or close one dated task.                                 |
| `GET` [`/api/leads/[id]/timeline`](../../../../../../src/app/api/leads/%5Bid%5D/timeline/route.ts)                                                                                                      | Activities, stage history, and ownership history.                 |
| `POST` [`/api/leads/[id]/convert`](../../../../../../src/app/api/leads/%5Bid%5D/convert/route.ts)                                                                                                       | Transactional Lead-to-Proposal handoff.                           |
| `POST` [`/api/leads/[id]/review`](../../../../../../src/app/api/leads/%5Bid%5D/review/route.ts)                                                                                                         | Resolve one legacy review item.                                   |

## Cross-layer handoffs

- List reads call `parseLeadListQuery` from [`src/server/leads/queues.ts`](../../../../../../src/server/leads/queues.ts), then `listLeads` in [`workflow.ts`](../../../../../../src/server/leads/workflow.ts). Both list routes share the parser and query so counters, filters, and soft-delete rules cannot drift.
- Create, update, delete, import, detail, owners, and upcoming work delegate to `workflow.ts`.
- Lifecycle decisions delegate to [`lifecycle.ts`](../../../../../../src/server/leads/lifecycle.ts); activities and tasks to [`activities.ts`](../../../../../../src/server/leads/activities.ts); corrections to [`corrections.ts`](../../../../../../src/server/leads/corrections.ts); conversion to [`conversion.ts`](../../../../../../src/server/leads/conversion.ts); legacy review to [`legacy-review.ts`](../../../../../../src/server/leads/legacy-review.ts).
- [`_lib/route-helpers.ts`](../../../../../../src/app/api/leads/_lib/route-helpers.ts) owns two adapters: the positive-integer path parser and `LeadWorkflowError` to HTTP mapping. An unexpected error becomes a 500.
- Each successful write calls `logActivity` without awaiting it. An audit-log failure only prints to the console and never changes the response.
- The consumers sit outside this folder: `/leads` and `/leads/[id]`, `src/components/leads/*`, and the dashboard's [UpcomingFollowups](../../../../../../src/components/dashboard/UpcomingFollowups.jsx) widget, which reads `/api/leads/work`.

## Permission scopes

| Operation                                   | Grant                                                                                                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List, detail, timeline, work, review lookup | `leads:read`                                                                                                                                                                      |
| Owner directory                             | `leads:assign`                                                                                                                                                                    |
| Create                                      | `leads:create`; an explicit owner different from the caller also needs `leads:assign`.                                                                                            |
| Edit                                        | `leads:update`; a body containing only `owner_user_id` needs `leads:assign`; a mixed body needs both.                                                                             |
| Delete                                      | `leads:delete`                                                                                                                                                                    |
| Stage decision                              | `leads:update`; a decision carrying `owner_user_id` also needs `leads:assign`.                                                                                                    |
| Activities, tasks, corrections              | `leads:update`                                                                                                                                                                    |
| Conversion                                  | `leads:convert`, `leads:update`, and `proposals:create`, checked before any write.                                                                                                |
| Import                                      | `leads:import` and `leads:create`; an `owner_user_id` form field also needs `leads:assign`.                                                                                       |
| Legacy review                               | `leads:read`, then `leads:update` for stage, `leads:assign` for owner, or `leads:update` plus `proposals:read` for a Proposal link. An unknown type falls back to `leads:update`. |

Detail hides linked Proposal fields unless the caller has `proposals:read`; Project fields require `projects:read`. The review state remains visible.

## Legacy branches and traps

- The review route exists only for cutover evidence. Its per-type permissions and append-only decision history come from [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md).
- Conversion is idempotent. A Lead with a live canonical Proposal, or exactly one linked Proposal, returns that Proposal with `already_converted: true` and writes nothing. Several uncanonical links are a 409 conflict, never a guess. See [ADR-0032](../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md).
- The import parser maps headers by substring. The follow-up branch runs before the generic `date` branch, so "Next follow-up date" becomes `follow_up_date`. Owner columns become `owner_evidence` and are never resolved to a user; only the multipart `owner_user_id` field assigns.
- Import rows with a column-count mismatch are skipped and reported. A run that imports zero rows returns 400; a partial import returns 200 with `errors`.
- `parseLeadTaskActivityId` uses `parseInt`, so a path segment such as `12abc` resolves to Lead 12. The import owner parser is strict and rejects the same shape.
- `/api/leads/work` accepts only `upcoming`; the limit is clamped to 1–50. Any other scope returns 400 with `code: 'view_invalid'`.
- The conversion body may be empty. A non-empty body must be a JSON object or the route returns 422. Only `proposal_title` and `notes` are read.
- `UPDATE /api/leads/[id]` checks `Object.hasOwn(data, 'owner_user_id')`, so an explicit `null` owner still requires `leads:assign`.

## Related context

- [ADR-0031](../../../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md) owns legacy review and the one-canonical-Proposal rule.
- [ADR-0032](../../../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md) owns the activity log, stage vocabulary, corrections, and the handoff.
- [Lead operator guide](../../../../../../docs/app/leads/operator-guide.md) describes the screens and operator rules.
- [Leads integration guide](../../../../../../docs/app/leads/integration.md) owns HTTP proof against a disposable database.
- [Lead server modules](../../../../../../src/server/leads/) hold the command implementations; queue rules live in `src/lib/lead-queues.ts`.
- [API map](../README.md) links the sibling route areas.
