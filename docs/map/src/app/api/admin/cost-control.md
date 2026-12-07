# src/app/api/admin/cost-accruals/ and related cost controls

**Scope:** the financial-control routes around the company cost ledger: cost accruals, Project cost budgets, monthly close, closed-month revisions, and dated outward settlements. Source folders are `cost-accruals/`, `cost-budgets/`, `expenditure-close/`, `expenditure-revisions/`, and `expenditure-settlements/`.

All of them delegate to [src/lib/company-expenditure](../../../../../../src/lib/company-expenditure/index.ts). None reimplements a recognition, version, close, or currency rule.

## Entry points

| Folder and file                                                                                                                      | Contract                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [cost-accruals/route.ts](../../../../../../src/app/api/admin/cost-accruals/route.ts)                                                 | List accruals and capture a draft/pending-evidence row.                        |
| [cost-accruals/[id]/route.ts](../../../../../../src/app/api/admin/cost-accruals/[id]/route.ts)                                       | One accrual: remaining estimate, replacements, links, invoice choices.         |
| [cost-accruals/[id]/commands/route.ts](../../../../../../src/app/api/admin/cost-accruals/[id]/commands/route.ts)                     | `update`, `submit`, `recognize`, `reject`, `cancel`.                           |
| [cost-accruals/[id]/replacements/route.ts](../../../../../../src/app/api/admin/cost-accruals/[id]/replacements/route.ts)             | Supersede part/all of a recognized accrual with a recognized supplier invoice. |
| [cost-accruals/options/route.ts](../../../../../../src/app/api/admin/cost-accruals/options/route.ts)                                 | Active Projects and owners for the capture form.                               |
| [cost-budgets/route.ts](../../../../../../src/app/api/admin/cost-budgets/route.ts)                                                   | One Project's budgets; record a draft.                                         |
| [cost-budgets/[id]/route.ts](../../../../../../src/app/api/admin/cost-budgets/[id]/route.ts)                                         | One budget and its approval journal.                                           |
| [cost-budgets/[id]/commands/route.ts](../../../../../../src/app/api/admin/cost-budgets/[id]/commands/route.ts)                       | `update`, `submit`, `approve`, `withdraw`.                                     |
| [expenditure-close/route.ts](../../../../../../src/app/api/admin/expenditure-close/route.ts)                                         | Month close review and immutable snapshot insert.                              |
| [expenditure-revisions/route.ts](../../../../../../src/app/api/admin/expenditure-revisions/route.ts)                                 | Review and execute corrections to a closed month.                              |
| [expenditure-settlements/route.ts](../../../../../../src/app/api/admin/expenditure-settlements/route.ts)                             | Record and list dated outward cash movements.                                  |
| [expenditure-settlements/[id]/route.ts](../../../../../../src/app/api/admin/expenditure-settlements/[id]/route.ts)                   | One settlement and its versioned journal.                                      |
| [expenditure-settlements/[id]/commands/route.ts](../../../../../../src/app/api/admin/expenditure-settlements/[id]/commands/route.ts) | `update` or `cancel` one settlement.                                           |

## Authorization and transaction boundaries

| Surface           | Read                                         | Write                                                                         |
| ----------------- | -------------------------------------------- | ----------------------------------------------------------------------------- |
| Accruals, budgets | `other_expenses:read`                        | `other_expenses:update`; approval commands need `:approve`                    |
| Close             | `other_expenses:read` **and** `payroll:read` | `other_expenses:update` **and** `payroll:read`                                |
| Revisions         | same dual read                               | update: `other_expenses:update`; cancel: `:approve`; both plus `payroll:read` |
| Settlements       | same dual read                               | `other_expenses:update` **and** `payroll:read`                                |

Super admin bypasses the dual-resource checks in close, revisions, and settlements.
A `reports:read` grant alone opens none of these routes.
Project Activity access opens none of them.

The close and revision handlers start their own `withTransaction` where one coherent write matters.
The settlement handler delegates transaction ownership to `recordSettlement`.
The module commands accept the caller's connection; they do not open a second transaction beside it.
Accrual and budget commands call the module without a route-owned transaction, so the module owns it.

## Command contract

Every command carries `expected_version` and an optional reason / evidence reference.
A stale version returns `409` with the current version; a disallowed transition returns `422 command_not_allowed`; a missing reason returns `422 reason_required`; a missing row returns `404 not_found`.
A repeated idempotency key on a settlement or revision returns the existing row instead of writing twice.

Recognition is the authorizing act that turns a captured row into confirmed cost.
It never happens because a register status changed.
Recognized rows keep their journal and cannot be removed by ordinary register edits ([ADR-0018](../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)).

## Accruals

- Capture needs `other_expenses:create`; recognition needs `:approve`.
- A capture is `draft` or `pending_evidence`, not cost.
- `expected_version` is mandatory on every command.
- A revenue/expense accrual can be replaced by a recognized supplier invoice. A partial replacement matches the stated amount and leaves the remainder visible; a final replacement closes the remaining estimate and records the estimate-versus-actual difference with period, reason, and evidence.
- The replacement composes with order-consumption transfer: the accrual's active consumption is released and the invoice's native slices are recorded in the same transaction.
- `options` reads active Projects through `fetchProjectOptions()` and active users directly.

## Cost budgets

- A budget is a separate `project_cost_budgets` record, never a field on `projects`.
- Recording a draft needs `other_expenses:update`; approval needs `:approve` and approval evidence.
- A later approved budget supersedes an overlapping approved budget of the same Project, currency, and scope; it is never deleted.
- Withdrawing an approved budget needs approval. The route passes `actorCanApprove` from `hasPermission`, and the module enforces it under the row lock.
- A budget is compared with Incurred Project Cost only on matching Project, currency, `project_incurred_cost` scope, and an exactly matching month ([ADR-0019](../../../../../../docs/adr/0019-approved-cost-budgets.md)).

## Close and revisions

- Close review reads every source on one connection, then saves the frozen reconciliation to `financial_close_snapshots`.
- The review, the version check, and the insert are one transaction. A competing close loses on the unique month key.
- A blocker fails the close; warnings do not. Payroll finalization does not close supplier cost ([ADR-0024](../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md)).
- A revision names a target by id or stable UID, the target version, and the close version it read.
- The frozen snapshot never moves. The live reconciliation changes; the revision header keeps prior and new figures ([ADR-0025](../../../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md)).
- Revisions refuse payroll targets with `use_allocation_revision`; payroll attribution has its own contract.
- `revision_uid` is the idempotency key.

## Settlements

- A settlement is a dated outward movement, not a new cost.
- Payroll payments and petty-cash movements are native; a manual `payment` against them is refused. Withholding and deduction remittances remain allowed.
- A settlement whose currency does not match its target is refused; no conversion is inferred.
- `settlement_uid` is the idempotency key. The pre-check chooses `200` vs `201`, and the unique key still protects racing replays.
- The summary separates voucher funding from paid cash and discloses legacy gaps.

## Workarounds and traps

- `cost-accruals/[id]/commands` checks the conversion patch under camelCase names even though the HTTP patch is snake_case. A currency/conversion edit therefore needs approval only if the caller uses the module casing; this is an existing inconsistency.
- `cost-budgets/[id]/commands` accepts `scope` only when `isCostBudgetScope` recognizes it; an unknown value returns `422 invalid_scope` and never reaches the patch.
- `expenditure-close` chooses `201` for a new close and `200` for an idempotent repeat by comparing the pre-transaction snapshot.
- `expenditure-revisions` maps any command other than `cancel` to `update`.
- `expenditure-settlements` filters `target_cost_uid` in memory after loading the section.

## Existing proof

No route tests exist in these folders.
The shared module tests cover close, revision, budget, accrual, consumption, and settlement rules; they do not prove these HTTP wrappers, permission combinations, or response codes.
The report route tests and page-level tests exercise some payloads indirectly.

## Related context

- [Company expenditure implementation](../../../../../../docs/app/reports/company-expenditure-implementation.md) owns the end-to-end design and authorization table.
- [Expenses guide](expenses.md) owns the direct-cost and receipt registers these controls act on.
- [Procurement guide](procurement.md) owns supplier invoices and order consumption.
