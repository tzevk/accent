# src/app/admin/purchase-invoice

**Scope:** supplier invoices received from vendors, their register, and the recognition dialog that creates or changes recognized cost.

The register is CRUD through `ResourceFormModal`.
Financial identity, time allocation, tax evidence, and conversion are versioned commands owned by the dialog and the admin API.

## Entry points

| File                                                                                                            | Responsibility                                                                                                    |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/admin/purchase-invoice/page.tsx)                                           | List, stats, search/status filters, create/view/edit/delete, and the recognition entry point.                     |
| [SupplierRecognitionDialog.tsx](../../../../../../src/app/admin/purchase-invoice/SupplierRecognitionDialog.tsx) | Destination, service-period slices, tax, currency/conversion, links, and submit/recognize/reject/cancel commands. |

## Register

- `GET /api/admin/purchase-invoices` returns rows, pagination, and stats.
- Create uses `/api/vendors` autofill and `/api/admin/purchase-invoices/options` for projects.
- Versioned fields are disabled in edit and stripped before PUT: invoice date, all tax/amount fields, status, classification, project, service period, currency, tax treatment/evidence, withholding, reporting currency, and conversion evidence.
- Create removes a completely empty conversion triple. A partially filled triple is left for the server to refuse explicitly; a half-entered rate is not silently dropped.
- Withholding tax is labelled settlement-only and never reduces incurred cost.
- Delete calls `DELETE /api/admin/purchase-invoices/{id}` after confirmation.

## Recognition dialog

The dialog reads `GET /api/admin/purchase-invoices/{id}` and project options.
Every command posts to `/api/admin/purchase-invoices/{id}/commands` with the `financial_version` it read.

- Destination is Project, Company Overhead, Unallocated Cost, or explicitly unresolved. Project is required only for the Project destination.
- Service-period slices are optional. With no slices, the invoice's own service period applies. A slice total that differs from the invoice gross is shown as a warning, not blocked.
- Tax treatment `recoverable` is expected to carry evidence; the page states that gross stays in cost otherwise.
- Currency or reporting-currency changes clear the conversion rate, date, and evidence. Only changed conversion fields travel, so an unchanged value cannot trigger the approval gate.
- `withholding_tax_amount` defaults to zero when blank.
- Link candidates are payment payables that reference the invoice. Confirm or reject each; a confirmed link tracks the same cost and creates no second expense.
- Reject and cancel open a reason box. The commands carry `expected_version`; a stale version returns an error and writes nothing.

The recognition state labels are `draft`, `pending_evidence`, `recognized`, `rejected`, and `cancelled`.
Recognized amount, recognition period/basis, and converted amount are read-only summaries in the dialog header.

## Workarounds and traps

- The page imports `ResourceFormModal` and `SupplierRecognitionDialog`; a change to one rarely belongs in the other.
- `stripEmptyConversion` checks rate `<= 0`. A legitimate zero rate is therefore treated as absent.
- The register's status select is versioned and disabled on edit, but still present in the create form.
- Project options come from the invoice options endpoint, not `/api/projects`.
- The dialog's split keys are generated per mount; they are UI identity only and are not sent.
- No page-level permission gate. See [procurement](../../api/admin/procurement.md) and [cost control](../../api/admin/cost-control.md) API guides.

## Related context

- [Admin shell](../README.md), [other expenses](../other-expenses/README.md), and [cost accrual](../cost-accrual/README.md).
- [Company-expenditure library](../../../lib/company-expenditure/README.md) owns recognition and command rules.
- ADR-0020 and ADR-0018 are the recorded financial decisions.
