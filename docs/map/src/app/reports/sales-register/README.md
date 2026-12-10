# src/app/reports/sales-register

**Scope:** the Outstanding Balances page at `/reports/sales-register` and its HTTP contract. The server route and invoice arithmetic live in [src/app/api/reports/sales-register/route.ts](../../../../../../src/app/api/reports/sales-register/route.ts); this folder has one client file and no local test or data source.

## Purpose

List invoices with their gross value, CGST/SGST/IGST split, total with tax, receipt number, payment received, TDS, GST hold, net receivable, payment date, and overdue days. The page is a read-only financial view: the server builds the rows and the client only sorts, optionally hides zero-value rows, and sums the visible set.

## Entry points

- [page.tsx](../../../../../../src/app/reports/sales-register/page.tsx) is the whole client surface. It fetches `/api/reports/sales-register` with `from_date`, `to_date`, and `search`, and renders summary cards, filters, the invoice table, and a footer total.
- Access accepts super-admin, `reports:read`, or the shared report field permission from `hasProjectActivitiesFieldPermission`.

## Boundaries and decisions

| Area          | Contract                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server filter | The API receives the date range and search term. The client does not re-filter by search or date; it reuses the returned array.                                               |
| Summary cards | `meta.total_entries`, `total_gross`, `total_tax`, `total_received`, and `total_receivable` describe the server-filtered result set. The page never recomputes them.           |
| Sorting       | Eight columns sort client-side: invoice date, company, invoice number, gross, total with tax, received, net receivable, and overdue days. Default is invoice date descending. |
| Footer totals | The footer sums the currently sorted and zero-filtered rows for gross, each tax, total with tax, received, TDS, GST hold, and net receivable.                                 |
| Zero filter   | The filter keeps a row only when gross, total with tax, or payment received is greater than zero.                                                                             |
| Links         | Invoice numbers open `/admin/invoice/edit/<invoice_id>`; receipt numbers open `/admin/payment-entry?search=<receipt_no>`.                                                     |
| Formatting    | Amounts use `formatCurrency` and dates use `formatDate` from [src/lib/format.js](../../../../../../src/lib/format.js), matching the rest of the admin surfaces.               |

## Workarounds and traps

- The zero-filter state is inverted relative to its labels. `showZero` defaults to `false`, so all rows are displayed while the button reads "Show All". Setting it to `true` removes zero-value rows and changes the label to "Hide Zero". The first click hides rows instead of showing them.
- A row is treated as zero using only gross, total with tax, and payment received. A row with all three at zero but a nonzero TDS, GST hold, or net receivable disappears when the filter is active.
- The summary cards come from server `meta`; the footer comes from the displayed rows. Hiding zero rows changes the footer and the row count, but not the cards.
- Clear resets search and both dates but leaves the zero filter and the current sort in place.
- The report query is enabled as soon as auth finishes loading (`!authLoading`), before `hasAccess` is known. The access screen is presentation only; the API's 403 is the real gate.
- Search is part of the query key, so every keystroke starts a request. There is no debounce or local name filter.
- Text sorting uses `localeCompare`; numeric sorting uses `Number`. A null invoice date sorts as an empty string, and a null numeric value sorts as 0.
- Only the eight listed columns are sortable. CGST, SGST, IGST, TDS, GST hold, receipt, payment date, and remarks have no sort control.
- The response types include `due_date`, `po_number`, `po_id`, `thirty_days_credit`, and `remark`, but this table renders none of them. They are unused here, not proof of a missing column.
- The visible heading and breadcrumb say "Outstanding Balances"; the folder and API path say sales-register. Search for either name.
- The page has no export, print, or pagination action. It renders every returned row in one table.
- The tax columns show an em dash for zero values, while the footer always prints the summed amount.

## Files

| File                                                                  | Role                                                                 |
| --------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/reports/sales-register/page.tsx) | Fetch, summary cards, filters, sortable invoice table, footer totals |

## Related context

- API map: [src/app/api/README.md](../../api/README.md). The route is [route.ts](../../../../../../src/app/api/reports/sales-register/route.ts).
- Shared permission helper: [src/utils/report-permissions.ts](../../../../../../src/utils/report-permissions.ts). Shared formatting: [src/lib/format.js](../../../../../../src/lib/format.js).
- Report index: [../README.md](../README.md). Canonical rules: [AGENTS.md](../../../../../../AGENTS.md), [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md), [GLOSSARY.md](../../../../../../GLOSSARY.md).
