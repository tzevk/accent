# src/app/api/admin/quotations/ and related quotation registers

**Scope:** client quotation list/create/edit/delete, project-linked quotation reads, number preview, and PDF output. `standalone-quotations/` writes the same `quotations` table with a fuller annexure payload but no project/proposal source switch.

Quotations are commercial documents. They are not cost records and do not feed the expenditure ledger.

## Entry points

| File                                                                                                           | Contract                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [route.js](../../../../../../src/app/api/admin/quotations/route.js)                                            | `GET` union of `quotations` and `project_quotations`; `POST` create/upsert; `PUT` update the `quotations` table; `DELETE` by source. |
| [[id]/route.js](../../../../../../src/app/api/admin/quotations/[id]/route.js)                                  | Source-aware `GET` and `PUT` for `proposal`, `project`, or `quotations`. No `DELETE`.                                                |
| [download/route.js](../../../../../../src/app/api/admin/quotations/download/route.js)                          | Puppeteer-rendered quotation plus Annexure I.                                                                                        |
| [next-number/route.js](../../../../../../src/app/api/admin/quotations/next-number/route.js)                    | Preview `ATSPL/Q/MM/YY-YY/NNN`.                                                                                                      |
| [[id]/project/route.js](../../../../../../src/app/api/admin/quotations/[id]/project/route.js)                  | Set or clear a quotation's `project_id`.                                                                                             |
| [standalone-quotations/route.js](../../../../../../src/app/api/admin/standalone-quotations/route.js)           | Create a standalone quotation in `quotations`.                                                                                       |
| [standalone-quotations/[id]/route.js](../../../../../../src/app/api/admin/standalone-quotations/[id]/route.js) | Read/update a standalone quotation.                                                                                                  |

## Sources and defaults

- The collection `GET` defaults to `all`: both `quotations` and `project_quotations`. `source=quotations` or `source=projects` narrows it.
- `GET /quotations/[id]` defaults to `source=project`. The list and the detail route therefore disagree on the default source. Callers must pass `source`.
- `PUT /quotations/[id]` supports `proposal`, `project`, and `quotations`; each branch writes a different table and column set.
- The collection `PUT` always updates `quotations`, regardless of any `source` query.
- `DELETE /quotations?source=proposal` does not delete a proposal. It clears the quotation fields on the proposal row.

## Numbering and sanitization

- Numbers are `ATSPL/Q/<MM>/<YY-YY>/<NNN>` with an April-start financial year.
- A generated number reads the newest active row for the month/FY with `FOR UPDATE`; the unique active-number index is the backstop and duplicate-key errors retry.
- A client-supplied number uses `ON DUPLICATE KEY UPDATE`, preserving the historical idempotent save. A generated number uses a plain insert so a lost race surfaces as a duplicate and retries.
- `next-number` repeats the read without a lock. It is a preview, not a reservation.
- Rich-text columns (`subject`, `notes`, `terms`, `scope_items`, annexure fields) are sanitized at the write boundary ([ADR-0012](../../../../../../docs/adr/0012-rich-text-trust-boundary.md)). The download re-sanitizes rich text before rendering.

## PDF output

- `download` supports `source=project` (default), `source=proposal`, or `source=quotations`.
- It duplicates the detail route's project/proposal lookup, then builds the quotation page and Annexure I.
- Rich text is sanitized again; plain text is escaped, then list/newline syntax is rebuilt as `<ul>` / `<ol>`.
- Chromium runs through `@sparticuz/chromium` on Vercel, with `maxDuration = 60` for the cold inflate; locally it uses `localPdfBrowserArgs()`.
- `blockNonLocalRequests(page)` restricts fetches. The logo is inlined as a data URI, falling back to an origin URL.
- It logs download-stage timings. Those logs are diagnostics, not a stable contract.

## Standalone quotations

- They write `quotations`, not a separate table.
- They carry the full annexure set, scope items, and the same number sequence.
- `POST` sanitizes and validates; `PUT` rewrites all fields and rejects duplicate active numbers with `409`.
- There is no standalone list or delete route in this folder.

## Workarounds and traps

- The collection `GET` supports `limit=0` to return everything, but still computes `totalPages` by dividing by `limit`. Do not use that shape as a general pagination contract.
- The collection `GET` sorts in memory after both queries; it does not paginate in SQL.
- `PUT /quotations/[id]` with `source=quotations` stores `net_amount` as both `total` and `net_amount`, and derives `valid_until` as quotation date plus 30 days.
- `PUT /quotations/[id]` with `source=project` stores the first scope item's description as `scope_of_work`.
- `standalone-quotations` and `quotations/[id]` duplicate the annexure mapping instead of sharing a helper. Keep both in sync when a column changes.
- `next-number` requires only an authenticated session. It is not protected by a `proposals` permission.
- The quotation PDF's first page uses a 50 mm top margin for letterhead; later pages use 15 mm.

## Existing proof

No route tests exist in either folder.
Invalidation and number behavior are inferred from the SQL and from the UI consumers under `src/app/admin/quotation/` and `src/app/admin/quotation-outgoing/`.
There is no render test for the PDF or the Annexure layout.

## Related context

- [Invoices guide](invoices.md) owns client invoicing and order balance.
- [Orders guide](orders/README.md) owns canonical client orders.
- [ADR-0012](../../../../../../docs/adr/0012-rich-text-trust-boundary.md).
