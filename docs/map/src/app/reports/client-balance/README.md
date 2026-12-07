# src/app/reports/client-balance

**Scope:** the client-level balance sheet and its per-client drill-down. The server endpoints live in [src/app/api/reports/client-balance](../../../../../../src/app/api/reports/client-balance/route.ts).

## Purpose

Show money invoiced, received, issued, and still owed for every client, plus the pipeline value of quotes. The index page keeps one row per client; the detail page lists the underlying invoices, receipts, issued payments, quotes, and AR entries.

## Entry points

- [page.tsx](../../../../../../src/app/reports/client-balance/page.tsx) is the client index. It calls `GET /api/reports/client-balance` with the selected date range.
- [[client]/page.tsx](../../../../../../src/app/reports/client-balance/%5Bclient%5D/page.tsx) is the detail page. It calls `GET /api/reports/client-balance/detail` with `client_name` plus the optional range.
- Both pages gate on super-admin, report read, or the reports field permission, using `useSessionRBAC` and `hasProjectActivitiesFieldPermission`.

## Boundaries and decisions

| Area                  | Current behaviour                                                                                                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date range            | Index defaults to the first day of the current month through today. The range is sent as `from_date` / `to_date`; the server decides opening balance, period movements, and closing balance. |
| Filtering and sorting | Client-side only. `isZeroClient` hides clients whose every figure is zero; the "Show All" toggle restores them. Sorting is local and toggles direction per column.                           |
| Totals                | The index sums the rows it currently displays. The detail page recomputes invoiced, received, issued, net, and pipeline from detail rows instead of using summary fields.                    |
| Links                 | Each client name links to `[client]` and forwards the same date range. The detail page's Back and breadcrumb links preserve it.                                                              |
| Detail sections       | Invoices, payments received, payments issued, quotes, and AR entries each render their own table and subtotal. Empty sections state that explicitly.                                         |
| Permission            | Query is disabled until auth resolves and access passes.                                                                                                                                     |

## Workarounds and traps

- `getFirstDayOfMonth` and `getToday` derive their strings from `toISOString()`, so the default range follows UTC, not local midnight. A viewer far from UTC can see a different first day than expected.
- The client name is both the route segment and the query key. It is URL-encoded on the link and decoded with `decodeURIComponent` on read. `%5Bclient%5D` encodes the directory name (Next.js dynamic segment), not the report's own data.
- The index's client-side totals cover visible rows only. "Show All" changes the totals because hidden zero rows contribute zero anyway; search does change them because rows are filtered out.
- `isZeroClient` checks every optional period field as well as the lifetime fields. Adding a new response field without adding it here silently keeps a nonzero client hidden.
- The detail page computes `netBalance = invoiced - received + issued`; issued payments increase what the company owes. It does not use the index's `net_balance` or `closing_balance`.
- Status colours are a local `statusColor` mapping over lowercase status strings. A status outside the switch falls back to grey.
- Amounts use `en-IN` grouping and always two decimals. The pages do not use the shared `formatNumber`, which would round differently.
- There is no export or print action. The pages are views over the report API.

## Related context

- [Reports index](../README.md)
- The server aggregates and SQL live under [src/app/api/reports/client-balance](../../../../../../src/app/api/reports/client-balance/).
- Canonical wording: [GLOSSARY.md](../../../../../../GLOSSARY.md). Coding rules: [CODING_STANDARDS.md](../../../../../../CODING_STANDARDS.md).
