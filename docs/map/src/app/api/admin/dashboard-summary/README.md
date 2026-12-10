# src/app/api/admin/dashboard-summary/

**Scope:** the single payload behind the admin dashboard: lifetime KPI counts and their 7-day delta, proposal sales buckets, Utilization, top Projects by Logged Hours, and the Logged-versus-Capacity trend.

The response contract lives in `src/lib/dashboard-summary` as types only, so the client and route cannot drift ([ADR-0028](../../../../../../../docs/adr/0028-admin-dashboard-data-contract.md)).

## Entry points

| File                                                                                    | Contract                                                   |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [route.ts](../../../../../../../src/app/api/admin/dashboard-summary/route.ts)           | `GET ?window=month\|week`; super-admin only.               |
| [route.test.ts](../../../../../../../src/app/api/admin/dashboard-summary/route.test.ts) | Fake-timer suite over mocked `query` and `getCurrentUser`. |

The page consumer is [admin/dashboard/page.jsx](../../../../../../../src/app/admin/dashboard/page.jsx).

## Windows and period

- `month` is the default and covers the full calendar month, `[month-01, month-end]`.
- `week` is the rolling last 7 days ending today.
- The period uses the server's local calendar day, not the client's.
- An unknown window returns `400` before any query.

## Data sources

- KPI counts are `COUNT(*)` and 7-day-over-previous-7 sums over `leads`, `proposals`, `companies`, and `projects`.
- Sales reads `proposals` created inside the window, groups by lowercased status, and zero-fills Pending, Approved, Draft, and Rejected.
- A status outside those four is counted in `unmapped` and named in `statuses`; the total and conversion still include it.
- Project hours come from `logged_activity_assignments.daily_entries`, filtered by the window and excluding `Cancelled`. A missing project, a non-positive id, or zero window hours drops the row.
- Utilization and the trend come from the employee-utilization data source: `fetchUtilizationData(month)` for month, `fetchUtilizationRangeData(start, end, start, end)` for week.
- Money is summed with `@/lib/money`; hours are rounded to 2dp at the JSON boundary.

## Response and failure behavior

- The payload includes `window`, `period`, `kpis`, `sales`, `utilization`, `projects`, `trend`, and `_meta.queryTimeMs`.
- `Cache-Control: private, max-age=30, stale-while-revalidate=60`.
- A failed fetch returns `500` with a generic error. It never returns a payload of zeroes that would look like an empty database.
- A true zero KPI stays `0` with delta `0`; it is not hidden.
- Utilization rows without a capacity percent are counted in `noCapacity` and kept off the ranked `rows` list.
- `totals.logged` and `totals.capacity` are expected to equal the sums of the trend buckets; the tests assert that footing.

## Authorization

`getCurrentUser` plus an explicit super-admin check (`is_super_admin === true || === 1`).
It is not a resource permission. A signed-in non-super-admin gets `403`; no session gets `401`.

## Workarounds and traps

- The route imports the report's data source and project display helper, so a change to the utilization report changes this dashboard. Do not fork the formula here.
- The week window can reach into the previous month but uses the current month's Payroll roster, matching the range lens. The tests pin a cross-month case.
- The sales conversion denominator is every proposal in the window, not the four buckets alone. A `converted` proposal raises the denominator without appearing in a bucket.
- Project names use `projectDisplayName`; a project without a title falls back to its name or code.
- `_meta.queryTimeMs` is wall-clock elapsed, not a database timing.

## Existing proof

[route.test.ts](../../../../../../../src/app/api/admin/dashboard-summary/route.test.ts) runs with fake timers and a mocked `query`.
It pins `401`/`403`/`400`, both windows, cache headers, zero handling, unmapped sales, project ranking, utilization bands, and trend footing.
It does not prove the real SQL or the utilization pipeline against MariaDB.

## Related context

- [Employee utilization report data source](../../../../../../../src/app/reports/employee-utilization/data-source.ts) owns the aggregation.
- [ADR-0028](../../../../../../../docs/adr/0028-admin-dashboard-data-contract.md).
