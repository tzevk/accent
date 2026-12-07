# src/app/company

**Scope:** the Company Master list, the single-company view, the company editor, and the pass-through layout. The HTTP handlers live under [src/app/api/companies](../../../../../src/app/api/companies).

## Purpose

Maintain the company directory that Leads and Proposals use as their client source. The list supports search, filters, sorting, pagination, CSV/Excel import, and inline add.

## Entry points

| File                                                                | Role                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [page.js](../../../../../src/app/company/page.js)                   | List + add tab, import, filters, sorting, pagination, delete. Guarded by `companies:read`. |
| [detail page.js](../../../../../src/app/company/[id]/page.js)       | Read-only company detail; fetches `/api/companies/:id`; no `AccessGuard`.                  |
| [edit page.js](../../../../../src/app/company/[id]/edit/page.js)    | Four-tab editor; guard is `companies:write`; saves with `PUT` and returns to the list.     |
| [layout.jsx](../../../../../src/app/company/layout.jsx)             | Pass-through layout.                                                                       |
| [edit backup](../../../../../src/app/company/[id]/edit/page.js.bak) | Tracked pre-tab backup. Not a route; no guard.                                             |

## Boundaries and decisions

- The list fetches `/api/companies` with `page`, `limit: 20`, `sortBy`, `sortOrder`, and optional `search`, `industry`, `city`. Server stats supply the total when present; otherwise the page counts the current page.
- Search is debounced 350 ms; Enter flushes it immediately. Sorting resets to page 1. Filter option lists are hard-coded, not derived from data.
- CSV import is parsed in the browser with PapaParse, normalised from several header spellings, then posted as JSON. Excel files are posted as multipart to `/api/companies/import`. The template downloads 14 columns, while the normaliser accepts more.
- Editing keeps `company_id` read-only/disabled. The current save returns to `/company`; the backup returned to the detail page.
- Detail and edit read the route `params` promise with `await`, matching this app's dynamic-route convention.

## Workarounds and traps

- [layout.jsx](../../../../../src/app/company/layout.jsx) still says authentication is handled by “middleware”. The active gate is [proxy.ts](../../../../../src/proxy.ts); the layout only passes children through.
- Detail has no `AccessGuard`, so a user who reaches the URL depends on the API and proxy for authorization.
- The add form includes fields the list never shows (`gstin`, `pan_number`, `company_profile`, `state_code`). Do not trim them when touching the form.
- Import failures are reported with `alert`/`console`, not inline field errors. A failed list fetch clears the table to its empty state.
- The `.bak` file is historical and differs materially: fewer fields, no tab shell, no `AccessGuard`, and a different post-save destination. Do not treat it as an alternate implementation.

## Related context

- [Leads](../leads/README.md) and [Proposals](../proposals/README.md) both consume the company directory.
- [Sidebar](../../../../../src/components/Sidebar.jsx) and [Navbar](../../../../../src/components/Navbar.jsx) link `/company`.
- [Root shell](../shell.md), [API boundary](../api/README.md).
