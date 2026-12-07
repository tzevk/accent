# src/app/admin/other-expenses

**Scope:** the other-expense register and its review surface: direct operating cost, receipt copies, unresolved classification, and versioned financial commands.

The route has two tabs. Register handles entry and ordinary edits. Review handles possible duplicate references and entries missing classification or evidence.

## Entry points

| File                                                                                                | Responsibility                                                                   |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/admin/other-expenses/page.tsx)                                 | Register tab, stats, filters, `ResourceFormModal`, and the review-target dialog. |
| [other-expense-review.tsx](../../../../../../src/app/admin/other-expenses/other-expense-review.tsx) | Review panel, copy decisions, unresolved list, review dialog, and command calls. |

The admin shell admits an identity with `other_expenses:read` even without create/approve. The page lists and reviews through the same APIs; those APIs still refuse writes.

## Register

- `GET /api/admin/other-expenses` accepts search, status, `recognition_state`, page, and limit.
- Create sends the whole register plus the module's financial fields. Blank optionals become `null`; a missing amount stays unknown, never zero.
- Edit shows versioned financial fields disabled and strips them before PUT, so a register edit cannot change cost without a version, reason, and journal entry.
- `payee_type` switches between vendor and employee; the unused identifier fields are removed before submit.
- Stats include total, submitted, approved, rejected, total amount, and approved amount.
- Delete calls `DELETE /api/admin/other-expenses/{id}`.

## Review tab

The queue comes from `GET /api/admin/other-expenses/review` and has three groups:

| Group            | Meaning                                                          | Action                                      |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------- |
| `pending_copies` | A similar vendor/amount reference preserved as a candidate       | Confirm as receipt copy or reject the match |
| `linked_copies`  | Confirmed evidence attached to a recognized cost                 | Read-only                                   |
| `unresolved`     | Open entries missing classification, period, source, or evidence | Open the review dialog                      |

A candidate is never merged by similarity alone. Confirming links the entry as a receipt copy of an existing cost and adds no cost. Rejecting keeps it a standalone cost. Both decisions carry the version the reviewer read.

## Review dialog

- Reads `GET /api/admin/other-expenses/{id}` with `gcTime: 0` so commands start from the stored version, not a cached one.
- Destination, project, service period, bill date, currency, tax treatment/evidence, source/evidence, and reporting conversion fields are editable.
- Only changed currency and conversion fields are sent; an unchanged value cannot trigger the approval gate, while an explicit clear still travels.
- Commands post to `/api/admin/other-expenses/{id}/commands` with `command`, `expected_version`, `reason`, evidence, and an `update` patch.
- The dialog offers Recognize, Reject, and Cancel; the server owns allowed transitions, and a refusal surfaces as an error.
- A receipt copy cannot be recognized. It can be unlinked through `/review` with `unlink_copy`.
- A non-copy entry can be confirmed as a receipt copy through `/review` with `confirm_copy` and a target cost id.

## Workarounds and traps

- The review dialog is both an editor and a command surface. The Save button sends only changed financial fields; the command buttons carry the version.
- `converted_amount` is displayed only when non-null; a missing conversion is not an error.
- Currency is left blank when stored blank instead of inheriting INR silently.
- A failed version check leaves the form open; re-read by closing and reopening, or refresh.
- The register's create path uses `toCreatePayload`; the edit path uses `stripFinancialFields`. They intentionally differ.
- No page-level permission check beyond the shell. See [expenses API](../../api/admin/expenses.md).

## Related context

- [Admin shell](../README.md), [petty cash page](../../../../../../src/app/admin/petty-cash-expenses/page.tsx), [purchase invoices](../purchase-invoice/README.md), and [cost accruals](../cost-accrual/README.md).
- [Direct-expense API](../../api/admin/expenses.md) and the [company-expenditure library](../../../lib/company-expenditure/README.md).
- ADR-0018 (versioned commands) and ADR-0020 (single supplier cost).
