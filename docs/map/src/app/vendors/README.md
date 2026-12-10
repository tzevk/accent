# src/app/vendors

**Scope:** the Vendor Master list, create form, detail view, editor, and pass-through layout. API handlers live under [src/app/api/vendors](../../../../../src/app/api/vendors).

## Purpose

Maintain suppliers, subcontractors, consultants, OEMs, and service providers, including contact, compliance, banking, performance, and warning notes.

## Entry points

| File                                                          | Role                                                           |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| [page.jsx](../../../../../src/app/vendors/page.jsx)           | Guarded list, stats, local search/type/status filters, delete. |
| [new/page.jsx](../../../../../src/app/vendors/new/page.jsx)   | Six-tab create form; `POST /api/vendors`; returns to the list. |
| [detail page](../../../../../src/app/vendors/[id]/page.js)    | Read-only detail with ratings, warnings, and delete.           |
| [edit page](../../../../../src/app/vendors/[id]/edit/page.js) | Six-tab editor; `PUT /api/vendors/:id`; returns to the list.   |
| [layout.jsx](../../../../../src/app/vendors/layout.jsx)       | Pass-through layout.                                           |

## Boundaries and decisions

- Only the list is wrapped in `AccessGuard` with `vendors:read`. Create, detail, and edit have no client guard; the proxy and API own authorization.
- The list fetches all vendors once and filters in the browser. Stats count every vendor, not the filtered subset.
- Tabs are Basic Information, Contact Information, Registration & Compliance, Financial Information, Performance & History, and Attachments.
- Attachment fields are comma-separated file paths/URLs, not uploads. The form says upload support can be added later.
- Ratings are numeric 0–5 and rendered as stars. A falsy rating shows “Not rated” rather than zero stars.
- Vendor IDs are described as auto-generated (`XXX-MM-YYYY`) when left empty; the server owns generation and uniqueness.
- Detail and edit delete/update through the same API; both alert on failure and both route back to `/vendors` after a successful delete or update.

## Workarounds and traps

- `layout.jsx` repeats the stale “authentication is handled by middleware” comment; the layout itself is a no-op.
- The editor's save button uses a local `purple-600` class while the create page uses the brand gradient; both submit the same field shape.
- Performance ratings and warning notes are free text/number fields; no server-side calculation is implied by the UI.
- No test file exists in this folder.

## Related context

- [Root shell](../shell.md), [company](../company/README.md), [API boundary](../api/README.md).
