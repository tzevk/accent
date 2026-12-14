# src/app/api/projects/

**Scope:** the Project HTTP surface: collection and list reads, section saves, membership and lifecycle commands, activity assignments, discussions, work logs, and the Project's financial documents.

Most handlers resolve the target through one shared access helper, then enforce a section or action right. The helper, the section vocabulary, and the commercial boundary live in [`src/lib/project-rights/`](../../../../../../src/lib/project-rights/); [ADR-0034](../../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) owns the decision.

## Entry points

| Route file                                                                                                        | Use                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [`route.js`](../../../../../../src/app/api/projects/route.js)                                                     | `GET` all openable Projects; `POST` create; `DELETE ?id=` soft delete.                                                                    |
| [`list/route.js`](../../../../../../src/app/api/projects/list/route.js)                                           | Filtered list page payload plus stats.                                                                                                    |
| [`mom-upload/route.js`](../../../../../../src/app/api/projects/mom-upload/route.js)                               | Upload or inline-serve a Minutes-of-Meeting attachment.                                                                                   |
| [`[id]/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/route.js)                                       | Detail, one-section `PUT`, soft delete.                                                                                                   |
| [`[id]/detail/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/detail/route.js)                         | Edit-screen payload; `no-store`.                                                                                                          |
| [`[id]/activities/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/activities/route.js)                 | Project activity CRUD, including optional master save.                                                                                    |
| [`[id]/assign-activities/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/assign-activities/route.js)   | Bulk assignment read, create, reassign, delete.                                                                                           |
| [`[id]/followups/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/followups/route.js)                   | Project discussion rows.                                                                                                                  |
| [`[id]/member-details/route.ts`](../../../../../../src/app/api/projects/%5Bid%5D/member-details/route.ts)         | Member assumptions, query log, lessons learnt, and discussion contributions.                                                              |
| [`[id]/work-logs/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/work-logs/route.js)                   | Day-wise effective logged work, grouped by user.                                                                                          |
| [`[id]/team/route.ts`](../../../../../../src/app/api/projects/%5Bid%5D/team/route.ts)                             | Named team operation under a row lock.                                                                                                    |
| [`[id]/client-deployments/route.ts`](../../../../../../src/app/api/projects/%5Bid%5D/client-deployments/route.ts) | Client Deployments and monthly Client-Confirmed Hours for one project (#519).                                                             |
| [`[id]/deputation-billing/route.ts`](../../../../../../src/app/api/projects/%5Bid%5D/deputation-billing/route.ts) | Dated Client Billing Rates and the independent project/work-month billing close (#521); `payroll:read` alone gates wage/cost/margin keys. |
| [`[id]/status/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/status/route.js)                         | Lifecycle or board-column status move.                                                                                                    |
| [`[id]/invoice/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/invoice/route.js)                       | Project invoices and ATS/I numbering.                                                                                                     |
| [`[id]/quotation/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/quotation/route.js)                   | Project quotation and ATSPL/Q numbering.                                                                                                  |
| [`[id]/purchase-order/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/purchase-order/route.js)         | Canonical Project orders through `src/lib/company-expenditure`.                                                                           |
| [`[id]/init-data/route.js`](../../../../../../src/app/api/projects/%5Bid%5D/init-data/route.js)                   | Reference-master payload for the edit screen.                                                                                             |

## Access boundary

- `requireProjectAccess` in [`server.ts`](../../../../../../src/lib/project-rights/server.ts) resolves the session user, finds the project by `project_id`, `id`, or `project_code`, loads the stored Lead policy, and computes `ProjectRights`. Unknown, out-of-scope, and deleted targets all return the same 403 body so existence stays hidden. A missing session is 401.
- The browser consumers live under `src/app/projects/` (list, detail, edit form), `src/components/ProjectActivityTab.jsx`, `src/components/ActivityAssignmentModal.jsx`, and `src/components/projects/ProjectMemberDetails.tsx`.
- Project Team membership opens the workspace. Activity assignment alone does not. Explicit `projects:*` grants carry `led`, `assigned`, or `all` scopes.
- The response carries `rights`; `filterProjectForRights` removes unreadable sections and all five protected commercial columns (`budget`, `project_value`, `cost_to_company`, `profitability_estimate`, `actual_profit_loss`) as absent keys. For readers without `payroll:read`, it also deep-strips legacy manhours wage keys (`rate_employee`, `rate_company`, `salary_type`, entry `rate`) from `project_manhours_list` while keeping client rates and hours.
- `GET /api/projects` and `/api/projects/list` use `getCurrentUser`, then filter rows through `resolveProjectRights`. They do not require a global `projects:read`; a relationship or scoped grant is enough.
- Financial document routes require both the document resource grant and the matching `rights.financialAreas` flag. A denied area and a denied project share the same 403.
- Client deployments split authority deliberately: reads and hour entry use the `project_manhours` section rights, while HR confirmation additionally requires `payroll:update`. Neither surface carries wages, employee cost, client rates or margin. Writes are named operations (`create_deployment`, `record_hours`, `confirm_report`) validated before one READ COMMITTED transaction that locks the month's Payroll Run first (refusing finalized/paid months, including creation over any finalized month in its range), then employee, deployments, reports — the order payroll finalization (#520) and billing close (#521) reuse.
- Deputation billing (`deputation-billing/route.ts`) splits authority further: reads use `project_manhours` read or the invoice financial area; rate entry (`set_rate`) uses `project_manhours` edit or Finance (`invoices:update` plus `financialAreas.invoice`); close (`close`) is Finance-only. Wage, employee cost and margin keys exist only for `payroll:read` actors — other readers receive rows without those keys at all. Writes lock run row, then project row (`lockDeputationBillingProjectRow`), employees ascending, deployments, reports, then rates/close; billing may proceed after payroll finalization, and rate revisions into closed periods are refused.

## Section saves and lifecycle

- `PUT /api/projects/[id]` accepts `{ section, values }` only. `values` must be an object. The section must be a work section or `commercial`; fields are checked against that section's write map in [`section-save.ts`](../../../../../../src/lib/project-rights/section-save.ts).
- Rich text (`description`, `additional_scope`, `scope_of_work`) is sanitized before validation, so only sanitized text is stored or echoed.
- `status`, `project_team`, and protected commercial columns cannot be written through a work section. They return typed codes such as `UNKNOWN_FIELD`, `SECTION_NOT_WRITABLE`, or `PROTECTED_FIELD`.
- A `project_manhours` save runs under a `SELECT ... FOR UPDATE` lock on the project row: stored wages of matched rows are restored into the sanitized payload, and a wage set or change without `payroll:update` rolls back with `PROTECTED_FIELD`. Section editors without payroll grants still save client rates and hours freely.
- Status is a separate command: entering Completed needs `close`, leaving Completed needs `reopen`, and a non-completed board move needs project-details edit. A close grant cannot reopen and an update grant cannot close.
- Team changes accept only `operation`, `member`, `memberId`, `role`, and `replacementLeadId`. The route locks the stored row, recomputes rights against the locked team, enforces role vocabulary, and refuses last-lead removal without a replacement.
- Delete soft-deletes by the resolved row key. A zero-row update returns the generic 403, not a success.
- `DELETE /api/projects?id=` is the collection-level equivalent and uses the same delete right.

## Assignments, contributions, and work logs

- Assignment writes first check every target against the stored `project_team`. One non-member returns 409 `ASSIGNEE_NOT_PROJECT_MEMBER` before any write. The canonical Employee link comes from the live `users` row; a client `employee_id` is ignored.
- Reassignment locks the assignment row and checks `work_periods`. A recorded Work Period blocks reassignment and deletion with 409 `ASSIGNMENT_HAS_WORK_PERIODS`; unrelated foreign-key failures stay 500.
- `member-details` appends to `project_assumption_list`, `project_query_log_list`, or `project_lessons_learnt_list` under `SELECT ... FOR UPDATE`, then writes only that column. Discussion entries insert into `project_followups`. Server metadata (`id`, `created_by`, `created_at`) overrides client fields.
- Leads whose stored policy makes a section `hidden` or `view` cannot append to it; ordinary members keep contributing. A read-only non-member can open the workspace but cannot contribute.
- Work logs explode each assignment's `daily_entries` JSON in TypeScript, filter by date, and use IST defaults for an absent range. They compute from those entries, not from the stale `actual_hours` or `qty_completed` totals.
- Activity reads merge `project_activities_list` with `user_activity_assignments` by activity name for assignment, due date, and priority.

## Financial documents and numbering

- Invoice numbers use the highest active `ATS/I/<MM>-<YY>/<NNN>` plus one, with floor 228. Generation and insert share a transaction and `FOR UPDATE`; a duplicate-key collision retries up to five times. `GET` returns a preview number.
- Quotation numbers use `ATSPL/Q/<MM>/<YY-YY>/<NNN>` with floor 107 and an April–March financial year. The existence check, number generation, and upsert share one transaction.
- `POST /api/projects/[id]/invoice` rejects `tab_type: 'purchase_order'` with code `orders_are_canonical`. Orders now live in the canonical order store (ticket #310).
- Quotation writes sanitize `scope_of_work` at the boundary per [ADR-0012](../../../../../../docs/adr/0012-rich-text-trust-boundary.md).
- Invoice and quotation rows are read and written with the raw URL `id` as `project_id`, while access may resolve a `project_code`. A code-based URL can open the project but will not match its financial rows. The route tests mock these queries, so they do not prove this join.
- `dbConnect()` aliases `end()` to `release()`; the quotation route's `connection.end()` therefore returns the pooled connection rather than destroying it.

## Schema and legacy branches

- The projects table has two observed key layouts: baseline `project_id` and runtime `id`. Every write resolves the key column from the row the access helper returned. `findProjectRow` also accepts `project_code`.
- The collection `GET` checks `company_id` with the cached schema helper, joins companies and proposals, and falls back to a plain select only when the join reports a missing `company_id`.
- The status route writes both `status` and `project_status` when both columns exist.
- `PUT /api/projects/[id]` no longer accepts the old whole-form body; a body without `section` is a 400. The collection route no longer exports a whole-project `PUT`.
- `init-data` intentionally needs only a session. It exposes reference masters, including active users with employee and role joins. Each master has its own tolerant query and fallback so one missing table does not fail the screen.
- `mom-upload` accepts PDF, Office, image, and text types up to 10 MB. It stores bytes in `project_mom_documents` and serves them inline with a sanitized filename; it is not the generic upload rasterizer.

## Test evidence

Route tests sit beside each handler: collection, list, mom-upload, detail, activities, followups, work-logs, assignments, invoice, quotation, purchase-order, item route, status, team, client-deployments, deputation-billing, and member-details. They assert 401/403 bodies, absent commercial keys, typed conflicts, row-lock refusal, and unchanged data after denial. `init-data` has no route test in this folder.

## Related context

- [Project permissions design](../../../../../../docs/app/projects/permissions-design.md) owns the section matrix and acceptance scenarios.
- [ADR-0034](../../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) owns membership, Lead policy, and explicit scopes.
- [ADR-0012](../../../../../../docs/adr/0012-rich-text-trust-boundary.md) owns rich-text sanitization.
- [Canonical project tabs](../../../../../../src/lib/project-tabs.js) map tab ids to the section vocabulary.
- [Proposals API](../proposals/README.md) creates Projects from Proposals.
- [Money rules](../../../../../../docs/adr/0010-hours-logged-pay-basis.md) and [`src/lib/money.ts`](../../../../../../src/lib/money.ts) govern amount arithmetic where routes touch money.
- [API map](../README.md) links the sibling route areas.
