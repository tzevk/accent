# src/app/admin/cost-accrual

**Scope:** evidenced supplier work received but not yet invoiced: the accrual register, capture form, recognition commands, and replacement links.

An accrual is an estimate with a stated evidence basis.
An unused purchase-order balance is explicitly not evidence.

## Entry points

| File                                                                                                      | Responsibility                                                                          |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/admin/cost-accrual/page.tsx)                                         | Register with search/state filters, capture modal, pagination, and recognition dialog.  |
| [AccrualRecognitionDialog.tsx](../../../../../../src/app/admin/cost-accrual/AccrualRecognitionDialog.tsx) | State commands, remaining estimate, replacement invoices, difference, and source links. |

## Register and capture

- `GET /api/admin/cost-accruals` accepts `search`, `state`, `page`, and `limit`; `GET /api/admin/cost-accruals/options` supplies projects and owners.
- Capture posts to `/api/admin/cost-accruals` with description, vendor, optional supplier order `order_uid`, evidence basis, service period, classification/project, amounts, tax treatment/evidence, currency, source/evidence references, and owner.
- Evidence bases are `received_work`, `supported_estimate`, and `purchase_order`; the third is labelled "PO balance (not evidence)" and is not offered in the capture select.
- Classification values are `project`, `company_overhead`, `unallocated`, and blank for unresolved. Project is sent only for the Project classification.
- Blank amounts become `null`, not zero. Tax evidence and source/evidence references are optional per field.
- States shown: Draft, Pending evidence, Recognized, Rejected, Cancelled.

## Commands

The dialog reads `GET /api/admin/cost-accruals/{id}`.
Every command posts to `/api/admin/cost-accruals/{id}/commands` with `command`, `expected_version`, and a reason.

| Command     | Offered when                          |
| ----------- | ------------------------------------- |
| `submit`    | state is `draft`                      |
| `recognize` | `draft` or `pending_evidence`         |
| `reject`    | `draft` or `pending_evidence`         |
| `cancel`    | not already `rejected` or `cancelled` |

Recognize accepts only received work with evidence or a supported estimate.

## Replacement invoices

Replacement posts to `/api/admin/cost-accruals/{id}/replacements` with the chosen recognized invoice, `final`, optional matched amount, difference reason/period, evidence, and both expected versions.

- A partial replacement supersedes only the matched amount and leaves the remainder visible.
- A final replacement supersedes the whole remaining estimate and records the estimate-versus-actual difference.
- A blank matched amount means the remaining amount.
- A stale accrual or invoice version fails visibly; no retry is automatic.
- The list shows Estimate, Remaining, and Replaced. The dialog shows the active/released replacement rows and their difference.

The file header states that cancelling a replacement invoice releases its matched amount back to the accrual in the cancel command's own transaction. That release path lives with the invoice command, not this page.

## Workarounds and traps

- `order_uid` is a free-text supplier-order link, not a canonical order selector.
- Difference reason and period are relevant only when actual differs from estimate; the form always shows them.
- Source links are displayed as `role`, table, id, basis, and review state; they are not editable here.
- Amounts use `formatCurrencyIn(value, currency)`; do not substitute the INR-only formatter.
- No page-level permission gate. See [cost-control API](../../api/admin/cost-control.md).

## Related context

- [Admin shell](../README.md), [purchase invoices](../purchase-invoice/README.md), and [orders](../orders/README.md).
- [Company expenditure](../../../lib/company-expenditure/README.md) owns accrual and replacement rules.
- ADR-0018 records the versioned command model. No ADR in `docs/adr/` is titled for accruals; the source and library guide own that rule.
