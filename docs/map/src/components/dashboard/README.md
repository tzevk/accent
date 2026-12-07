# src/components/dashboard

**Scope:** presentation cards used by the dashboard surfaces: logged-hours trend, top-project bars, proposal mix, and the Lead work queue.

Three of the four components are pure: their data arrives as props and they never fetch. `UpcomingFollowups` fetches its own queue.

## Entry points

| File                                                                                   | Data boundary                                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [LoggedHoursTrend.tsx](../../../../../src/components/dashboard/LoggedHoursTrend.tsx)   | Props `points`, `window`, `loading`. Renders logged hours per bucket plus a dashed capacity line. |
| [ProjectsChart.jsx](../../../../../src/components/dashboard/ProjectsChart.jsx)         | Props `projects`, `loading`. Horizontal bars where each category label links to its project.      |
| [SalesAnalytics.jsx](../../../../../src/components/dashboard/SalesAnalytics.jsx)       | Props `sales`, `loading`. Toggles proposal counts and values through the shared donut.            |
| [UpcomingFollowups.jsx](../../../../../src/components/dashboard/UpcomingFollowups.jsx) | Props `limit` only. Fetches `/api/leads/work?scope=upcoming&limit=…` itself.                      |

## Boundaries and decisions

- `LoggedHoursTrend` treats a `partial` bucket as an unfinished slice of the same window. It marks the axis label "(in progress)" rather than clamping or dropping the bucket, and adds a note when any bucket is partial.
- `ProjectsChart` uses the datum index, not the project name, to resolve the custom Y-axis link. Two projects can share a name, and Recharts may drop crowded ticks.
- `SalesAnalytics` charts four canonical status buckets. Its centre total counts every proposal, including unmapped statuses, so the component discloses the unmapped count instead of implying the slices are the whole.
- `SalesAnalytics` hides the donut when the total is zero; an empty ring says nothing the text does not.
- `UpcomingFollowups` distinguishes a failed read from an empty queue. Rows come from the Lead activity log, so scheduled and completed work never look alike.
- `LoggedHoursTrend` and `ProjectsChart` disable series animation. `SalesAnalytics` uses `InteractiveDonut`, which animates unless reduced motion is requested.

## Workarounds and traps

- `UpcomingFollowups` shows its "View all follow-ups" footer only when `work.length > limit`. The request already caps the list at `limit`, so the footer cannot normally appear. Treat this as current behavior, not a reachable feature.
- `UpcomingFollowups` formats dates with `new Date(dateStr)` and day rounding. A date-only string is interpreted as UTC midnight; do not copy this pattern for IST business dates.
- `SalesAnalytics` passes colour tokens keyed by status name. A new status needs both the bucket map and the colour map updated.
- The loading placeholders use the `data-motion` attribute. Do not replace them with generic skeletons without checking the motion contract.
- The dashboards that own these cards are under [src/app/dashboard](../../app/dashboard/README.md); the read model is [src/lib/dashboard-summary.ts](../../../../../src/lib/dashboard-summary.ts).

## Related context

- Shared donut: [InteractiveDonut](../../../../../src/components/InteractiveDonut.jsx).
- Report cards: [reports/EmployeeReportCard](../../../../../src/components/reports/EmployeeReportCard.tsx).
- Dashboard data contract: [ADR-0028](../../../../adr/0028-admin-dashboard-data-contract.md).
- Attendance state cues: [ADR-0027](../../../../adr/0027-dashboard-attendance-state-cues.md).
- [Components root](../README.md).
