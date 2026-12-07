# src/lib/proposals

**Scope:** the quotation content contract, its publishing validation and totals, the print/PDF HTML renderer, the server PDF launcher, and the bundled font licence. Page and route code live outside this folder.

## Purpose

A Proposal's quotation is a stored revision, not a live view. This folder defines the 18 fixed sections, validates a draft before it becomes a numbered revision, calculates its commercial totals once, and renders the same HTML for preview and PDF. A saved revision must reprint exactly as issued.

## Entry points

- [quotation.ts](../../../../../src/lib/proposals/quotation.ts) is the content contract. It exports `quotationSections`, `createQuotationContent`, `quotationContentSchema`, `validateQuotationRevision`, `getQuotationTotals`, and `formatQuotationRevision`.
- [quotation-document.ts](../../../../../src/lib/proposals/quotation-document.ts) turns one stored `QuotationContent` into a standalone HTML page for print, PDF, and draft preview.
- [quotation-pdf.ts](../../../../../src/lib/proposals/quotation-pdf.ts) launches Chromium and renders that HTML to a Letter PDF. It is server-only.
- [NotoSans-OFL.txt](../../../../../src/lib/proposals/NotoSans-OFL.txt) is the SIL Open Font License 1.1 for the rupee-glyph subset embedded in the document styles.

## Content and validation rules

| Rule           | Current behaviour                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Section order  | 18 sections, ids `1`–`18`, in the order the printed quotation uses. Sections 1, 14, 17, and 18 are mandatory.                                             |
| Tables         | Six fixed tables: 7, 8, 9, 11, 17, and 18. Column keys and kinds are part of the contract.                                                                |
| Draft save     | `quotationContentSchema` is strict about unknown sections, fields, and table columns, but accepts a blank draft. Every field and table defaults to empty. |
| Publishing     | `validateQuotationRevision` is the gate. It requires a title, checks each active block, and skips checks for optional sections marked not applicable.     |
| Prose          | Empty TipTap markup is not content. `hasMeaningfulProse` strips tags and entities, then requires a visible character.                                     |
| Tables         | At least one complete row is required. A wholly blank row is ignored; a partly filled row reports its row number.                                         |
| Fees           | Licensing is derived from Section 7 only. Section 17 may be empty only when licensing is present.                                                         |
| Payment        | Section 18 milestones must total exactly 100%. Amounts and percentages reject non-positive values.                                                        |
| Money          | Amounts accept `₹`, `Rs`, or `INR`, commas, and at most two decimals. Totals use Decimal, so `0.10 + 0.20` prints `₹0.30`.                                |
| Revision label | `Rev-NN`, zero-padded to at least two digits. Negative and fractional numbers throw.                                                                      |

The schema accepts incomplete drafts on purpose. Validation, not parsing, decides what may be issued. The two layers must stay aligned: a field the schema accepts but validation ignores, or the reverse, changes what can be saved versus published.

## Rendering boundaries

- [quotation-document.ts](../../../../../src/lib/proposals/quotation-document.ts) uses only the supplied revision content. It never reads the live Proposal, so a historical revision cannot pick up later values.
- Prose fields pass through `sanitizeHtml` at render time as the second XSS layer. Titles, text fields, table cells, labels, and IDs use `escapeHtml`. See [ADR-0012](../../../../../docs/adr/0012-rich-text-trust-boundary.md).
- Table amount and percentage cells are formatted for display: bare digits gain `₹` or `%`, while already-qualified values stay as stored.
- The print logo is restricted to the repository asset or a base64 PNG data URL. The CSS token interpolation cannot be closed by a hostile `logoSrc`.
- The output has no scripts and no remote resources. The logo is the only image.
- [quotation-pdf.ts](../../../../../src/lib/proposals/quotation-pdf.ts) uses the packaged headless shell on Vercel and Puppeteer's local browser elsewhere; Windows prefers an installed Chrome. It blocks non-local requests with [pdf-request-guard.ts](../../../../../src/lib/pdf-request-guard.ts) before loading the HTML.
- The PDF waits for fonts and images, then prints with CSS page size. The document styles carry the Letter page frame, repeating table headers, and the rupee fallback font.

## Workarounds and traps

- The CSS contains a generated print-logo token. `renderQuotationHtml` replaces it once; do not pre-escape it.
- The embedded Noto Sans subset carries only U+20B9. Windows keeps Aptos/Arial. The licence comment points at the OFL file; keep both together.
- Print chrome is painted with page-margin boxes because Chromium can wrap fixed elements. Do not replace it with fixed-position borders without checking pagination.
- Section 17 generates a linked licensing row and a GST row when the data calls for them. The empty dash is suppressed when licensing supplies the only fee.
- Section 11 moves `totalDuration` into a generated summary row instead of printing a duplicate text field.
- `getQuotationTotals` returns formatted strings. Validation uses Decimal internals, so do not parse the display strings back to decide validity.
- The document renderer sorts sections numerically even though the catalog is already ordered. Keep ids numeric; string sort would put `10` before `2`.

## Related context

Parent guide: [src/lib](../README.md).

- [quotation.test.ts](../../../../../src/lib/proposals/quotation.test.ts) pins the section catalogue, schema, validation, totals, and revision labels.
- [quotation-document.test.ts](../../../../../src/lib/proposals/quotation-document.test.ts) pins order, escaping, linked totals, generated rows, and draft marking.
- [Quotation edit page](../../../../../src/app/admin/quotation/[id]/edit/page.jsx) and the quotation download route consume these modules.
- [ADR-0035](../../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md) records agreed proposal-pricing boundaries that are not implemented. Do not treat it as current quotation behaviour.
- [Documentation index](../../../../../docs/README.md) lists the operator-facing quotation material.
