# src/app/admin/cash-voucher

**Scope:** the petty-cash/cheque voucher list, create form, and edit form.

A voucher is a paper-style payment document with multiple bill lines.
The amount is stored in rupees and paise columns, and the printed words must agree with the numeric total.

## Entry points

| File                                                                                                                                                                        | Responsibility                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [page.jsx](../../../../../../src/app/admin/cash-voucher/page.jsx)                                                                                                           | List with stats, type/status filters, client-side search, print link, edit, and delete.                                                                                                                                                                                         |
| [new/page.jsx](../../../../../../src/app/admin/cash-voucher/new/page.jsx)                                                                                                   | Create form; fetches the next number and lookup lists, builds line items, posts `voucher_type: 'payment'`.                                                                                                                                                                      |
| [edit/[id]/page.jsx](../../../../../../src/app/admin/cash-voucher/edit/%5Bid%5D/page.jsx)                                                                                   | Loads one voucher, normalizes stored `line_items` (string or array), keeps its number read-only, updates line items, puts the same shape.                                                                                                                                       |
| [CashVoucherForm.tsx](../../../../../../src/app/admin/cash-voucher/CashVoucherForm.tsx) / [cash-voucher.css](../../../../../../src/app/admin/cash-voucher/cash-voucher.css) | Shared paper-voucher form matching the printed grid: header, seven minimum visible rows, total strip, and four signature boxes; shows stored values and field placeholders.                                                                                                     |
| [DevVoucherToggle.tsx](../../../../../../src/app/admin/cash-voucher/DevVoucherToggle.tsx) / [dev-fixtures.ts](../../../../../../src/app/admin/cash-voucher/dev-fixtures.ts) | Development-only data toggle for the create form. The `?data=demo\|worst\|empty\|one\|thousand` parameter swaps controlled fixture data through the page state; without a valid parameter the real create flow runs, and production builds skip the toggle and fixture loading. |

The list page also exposes a Receipt filter, but both create and edit force `voucher_type: 'payment'`.
No UI path in this folder creates a receipt voucher.

## Data flow

- `GET /api/admin/cash-vouchers` returns rows, pagination, and stats. `line_items` may arrive as a JSON string; the list parses it.
- `GET /api/admin/cash-vouchers/next-number` supplies the draft number.
- Lookup reads: `/api/employee-master/list` (paid to), `/api/projects/list` (optional project), `/api/masters/descriptions` and `/api/masters/account-heads` (active rows only). Stored values stay visible even when their master row is inactive or absent.
- `POST /api/admin/cash-vouchers` creates; `PUT /api/admin/cash-vouchers/{id}` updates; `DELETE /api/admin/cash-vouchers?id={id}` deletes from the list.
- Printing is a same-origin link to `/api/admin/cash-vouchers/download?id={id}&print=true`. Browser navigation sends the session cookie and keeps normal link behavior. The print document is a half-A4 paper voucher placed on the top half of an A4 portrait page with a 20mm left binding margin; the print toolbar can add another voucher below it (`?secondId={otherId}`).

## Money and text

Line items keep `amount_rs` and `amount_ps` as separate raw strings.
Only the computed total passes through `src/lib/money`: whole rupees plus paise divided by 100.
Invalid input counts as zero for the total, while the raw strings persist untouched.
The shared `numberToWords` helper in `src/lib/number-to-words.ts` formats totals as Indian-numbering words in `Rs <words> Only` form, omitting zero groups and supporting crore counts above 999.
`amount_in_words` is cleared when the total is zero.

## Workarounds and traps

- The edit form maps the stored `approved_by_name` into the `approved_by` field before saving. Verify what the API expects before renaming either field.
- The forms use `alert()` for failures and have no schema validation. The API is the only required-field authority.
- `prepared_by` defaults to the session user's display name; it remains editable.
- Dates are seeded with `new Date().toISOString()`, which is UTC, not local time.
- Both create and edit pages render `CashVoucherForm.tsx`; update the shared component for layout changes instead of duplicating markup.
- `CashVoucherForm.tsx` renders 25 line items per page once a voucher exceeds 25 rows; long voucher numbers and payee names wrap instead of clipping, and bill numbers show an ellipsis with the full value in `title`.
- There is no page-level permission check. Deleting or saving depends on the route's authorization, documented in [cash-vouchers API](../../api/admin/cash-vouchers/README.md).

## Related context

- [Admin shell and shared patterns](../README.md).
- [Cash-voucher API](../../api/admin/cash-vouchers/README.md) owns numbering, storage, and the print document.
- [Money helpers](../../../lib/README.md) and [formatting](../../../lib/README.md).
