# src/receipts/

**Scope:** tracked HTML print layouts for an invoice and a payment receipt.

Both files are standalone documents with inline CSS. No tracked source, script, test, or documentation file reads them.

## Files

| File                                                                                                    | Layout                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`templates/invoice.html`](../../../../src/receipts/templates/invoice.html)                             | A4 tax-invoice design at 794 by 1,122 pixels, with company header, invoice metadata, recipient and service boxes, line-item ledger, tax aggregation, amount in words, terms, remittance details, and signature blocks. |
| [`templates/payment-entry-receipt.html`](../../../../src/receipts/templates/payment-entry-receipt.html) | Short receipt with reference number, date, received-from paragraph, boxed amount, company sign-off, and a print rule with millimetre margins.                                                                          |

## Current wiring

These files are not imported and are not in `public/`, so Next does not serve them as static assets.
A repository-wide search of tracked source, scripts, tests, and docs found no reference to either path.

The live payment receipt PDF is generated elsewhere:

- [`src/utils/buildReceiptHTML.ts`](../../../../src/utils/buildReceiptHTML.ts) builds an HTML string from `ReceiptData`.
- [`src/app/api/admin/payment-entries/get-receipt-pdf/route.ts`](../../../../src/app/api/admin/payment-entries/get-receipt-pdf/route.ts) renders it through Puppeteer after an `admin:read` check.
- [`src/app/api/admin/invoices/download/route.js`](../../../../src/app/api/admin/invoices/download/route.js) builds its own invoice HTML for the invoice download.

Editing a file in this folder does not change a generated PDF.
If a static template becomes the intended source, add an explicit loader and output test, and remove the duplicate HTML path.

## Content and safety

The invoice carries fixed company identity, a sample client and invoice number, sample amounts, and bank fields that are placeholders.
The payment receipt carries a fixed reference, date, sample amount, and a named director signature block.
No live account number, credential, or API key was observed; the bank account and IFSC values are placeholders.

Treat the contents as document design, not as operational data.
Do not copy business details or payment fields into architecture notes.
Do not place real credentials or private customer data in either file.

## Boundaries and traps

- There is no template engine, data binding, or script in these files. Placeholders such as `[Company Name]` and `[Amount]` stay literal.
- Hardcoded sample values will print if the file is opened directly. They are not live records.
- The live generator uses `escapeHtml` for interpolated string fields; these static files have no interpolation, so they do not exercise that boundary. [ADR-0012](../../../../docs/adr/0012-rich-text-trust-boundary.md) owns the sink rule.
- Print behavior depends on the browser and its print settings. The CSS `@page` and `@media print` rules are layout instructions, not application behavior.
- No test reads these templates. There is no existing proof that a change produces a correct document.
- The similar name `payment-entry-receipt.html` does not make it the live payment-entry PDF template; the live route uses `buildReceiptHTML.ts`.

## Related context

- [Public static assets and proposal template](../../public/README.md)
- [API handlers](../app/api/README.md)
- [Root deployment configuration](../../configuration.md) for PDF runtime tracing
- [ADR-0012: rich-text trust boundary](../../../../docs/adr/0012-rich-text-trust-boundary.md)
