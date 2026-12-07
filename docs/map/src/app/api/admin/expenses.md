# src/app/api/admin/expenses/ and other-expenses/

**Scope:** two expense registers and their versioned command paths. `expenses` is the direct company-cost ledger. `other_expenses` is the voucher/bill register that also holds receipt copies waiting to be linked to a cost.

Both feed [src/lib/company-expenditure](../../../../../../src/lib/company-expenditure/index.ts); neither route reimplements recognition, period, tax, or currency rules.

## Entry points

| File                                                                                                                         | Contract                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [expenses/route.js](../../../../../../src/app/api/admin/expenses/route.js)                                                   | List direct costs; create through `recordCost`. Uses `other_expenses:read` / `:create`.                        |
| [expenses/[id]/route.js](../../../../../../src/app/api/admin/expenses/[id]/route.js)                                         | Read, operational edit, and soft delete. Uses `proposals:*`; financial fields and recognized cost are refused. |
| [expenses/[id]/commands/route.ts](../../../../../../src/app/api/admin/expenses/[id]/commands/route.ts)                       | `update`, `submit`, `recognize`, `reject`, `cancel` through `executeCommand`.                                  |
| [expenses/[id]/charges/route.ts](../../../../../../src/app/api/admin/expenses/[id]/charges/route.ts)                         | Approve a period consumption, depreciation, or amortization charge against a non-operating item.               |
| [expenses/[id]/charges/[chargeUid]/route.ts](../../../../../../src/app/api/admin/expenses/[id]/charges/[chargeUid]/route.ts) | Versioned `cancel` of one period charge.                                                                       |
| [other-expenses/route.ts](../../../../../../src/app/api/admin/other-expenses/route.ts)                                       | List/capture other expenses; `linked` is a distinct receipt-copy view.                                         |
| [other-expenses/[id]/route.ts](../../../../../../src/app/api/admin/other-expenses/[id]/route.ts)                             | Read, operational edit, soft delete; financial fields and recognized history are protected.                    |
| [other-expenses/[id]/commands/route.ts](../../../../../../src/app/api/admin/other-expenses/[id]/commands/route.ts)           | The five versioned commands. Patch fields stay snake_case.                                                     |
| [other-expenses/[id]/review/route.ts](../../../../../../src/app/api/admin/other-expenses/[id]/review/route.ts)               | `confirm_copy`, `reject_copy`, `unlink_copy` decisions.                                                        |
| [other-expenses/review/route.ts](../../../../../../src/app/api/admin/other-expenses/review/route.ts)                         | Review queue: duplicate candidates, confirmed copies, unresolved entries.                                      |

## Register versus command

The register owns operational fields: vendor, payee, description, category, payment details, receipt URL, notes, and the register's own `status`.
The command path owns financial fields: amount, tax, totals, dates, currency, conversion evidence, Project, classification, nature, service period, and recognition state.

A register `PUT` that includes a financial field returns `422 financial_fields_versioned` and names the fields.
A recognized row returns `409 cost_recognized`; the supported change is a versioned cancel, then a new record.
A closed month returns `409 month_closed` before the recognition-state check ([ADR-0024](../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md)).

Every accepted command requires `expected_version`, advances `financial_version`, and appends one `financial_cost_events` row ([ADR-0018](../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)).
`recognize`, `reject`, and `cancel` need `other_expenses:approve`; `update` and `submit` need `other_expenses:update`.
An `update` that touches a currency or conversion field is repriced, so it also needs approval.

## Family-specific behavior

### Direct expenses

- `POST` maps `total_amount` or `gross_amount` into the module's gross input; the module mints the expense number and cost identity.
- The list is raw SQL over `expenses` with `isDelete = 0`, status/category/search filters, and aggregate stats.
- `expenses/[id]` still authorizes with `proposals:read`, `:update`, and `:delete`. That predates the module extraction and differs from its sibling commands. Do not copy it.
- The `PUT` whitelist adds `approved_by` / `approved_at` when the register status becomes `approved`.
- A period charge is an approval: `capturePeriodCharge` refuses an operating item, a non-recognized source, a duplicate month/basis, or an amount above the remaining balance. Cancellation is versioned and reasoned.

### Other expenses

- `POST` requires `voucher_date`, `expense_category`, and `payee_type`; `captureOtherExpense` mints the number and identity or records a receipt link.
- The list computes a row number with `ROW_NUMBER()` and separates `linkedCopies` from `recognizedCost` in stats.
- `[id]` reads recognition state and `financial_cost_events` history. Deletion is refused for recognized cost or any row with recognized history (`cost_history_preserved`).
- `[id]/commands` receives the patch in HTTP snake_case and passes it through as `OtherExpensePatch`. Its conversion gate checks snake_case names.
- `[id]/review` resolves a receipt copy against a target cost; the review queue reads through the shared module and a pooled `query`.

## Workarounds and traps

- `other-expenses/[id]` `GET` returns a success body without a `data` object when the id does not exist. It does not 404. The UI must treat missing `data` as unavailable.
- `other-expenses/[id]/commands` parses the command and version before authorizing, so an unknown command is always `400`, never a permission decision. The petty-cash command route does the same.
- `other-expenses/[id]` distinguishes "recognized now" from "has recognized history"; a cancelled cost still cannot be deleted through the register.
- `expenses/[id]/commands` and `other-expenses/[id]/commands` use different patch casing. Read the module's `CostCommandInput` / `OtherExpensePatch` before sending one.
- `expenses/[id]` switches the register status to `approved` without a versioned command. That is operational approval, not cost recognition.
- `other-expenses/review` uses the shared module's candidate groups. Unresolved entries stay ungrouped rather than being guessed into a match.

## Existing proof

There is no route test in either folder.
The shared module suites cover recognition, period, tax, currency, close, and charge rules; they do not prove these handlers' permission or response shapes.
The page consumers under `src/app/admin/expenses` and `src/app/admin/other-expenses` carry the integration behavior.

## Related context

- [Cost-control guide](cost-control.md) covers close, revisions, accruals, budgets, and settlements.
- [Company expenditure implementation](../../../../../../docs/app/reports/company-expenditure-implementation.md) owns the full financial design.
- [ADR-0018](../../../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md), [ADR-0024](../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md).
