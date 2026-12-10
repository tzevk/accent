# public/

**Scope:** tracked static images, starter SVGs, and the proposal document template.

These assets serve browser screens and server-generated documents. Their consumers have different loading boundaries.

## Entry points

| Asset                                                                                                                                                                                                  | Role and consumers                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [accent-logo.png](../../../public/accent-logo.png)                                                                                                                                                     | Full company artwork used by sign-in, reports, payroll slips, PDF routes, and spreadsheet exports.                                              |
| [accent-mark.png](../../../public/accent-mark.png)                                                                                                                                                     | Transparent navigation mark, imported by [navigation-2.tsx](../../../src/components/watermelon-ui/navigation-2.tsx).                            |
| [logovercel.png](../../../public/logovercel.png)                                                                                                                                                       | Larger company artwork despite its filename. No reference appeared in the inspected source/script asset search.                                 |
| [proposal_format.docx](../../../public/templates/proposal_format.docx)                                                                                                                                 | Word template located by [Proposal export](../../../src/app/api/proposals/export/route.js). Contains fixed commercial text and company details. |
| [file.svg](../../../public/file.svg), [globe.svg](../../../public/globe.svg), [next.svg](../../../public/next.svg), [vercel.svg](../../../public/vercel.svg), [window.svg](../../../public/window.svg) | Starter artwork retained in source control. No reference appeared in the inspected source/script asset search.                                  |

## Boundaries and decisions

The navigation mark derives from the full logo; [DESIGN.md](../../../DESIGN.md#navigation) records its provenance.
Replacing one image does not replace the other.

PDF routes sometimes read the logo from disk and embed a data URI.
A browser-relative image path is not interchangeable with document-generation loading.
Read the affected [API guide](../src/app/api/README.md) before changing those consumers.

The Word template includes fixed wording, payment terms, and sign-off text.
Treat template edits as document-output changes, not just artwork replacement.
Avoid copying its business details into architecture notes.

## Related context

- [Root deployment configuration](../configuration.md) explains PDF runtime tracing and upload response headers.
- [Proposal API](../src/app/api/proposals/README.md) owns document export context.
- [Shared components](../src/components/README.md) locates browser and payroll-document consumers.
- [Receipt template context](../src/receipts/README.md) distinguishes retained static layouts from the live receipt generator.
