# Employee activities in one large column

**Status:** Proposed. Not implemented. **Priority:** P1.

> Request: all employee activities should show up in one large column, all at
> once. Target: the Employee Report at `/reports/employee-report`, the
> consolidated employee-activity view added for #96.

## Problem

The report returns every employee and every daily activity row in one
response (`GET /api/reports/employee-report`). The page then renders one card
per employee. Each card is a fixed eight-column table
(`src/components/reports/EmployeeReportCard.tsx`):

| Sr No | Date | Project No. | Project Name | Sub-Activity | Assign MH | Actual MH | Unit/Qty |
| ----- | ---- | ----------- | ------------ | ------------ | --------- | --------- | -------- |

The activity name shares a narrow column with the sub-activity. Long names
truncate. On a phone the table is unreadable. A reader must scan across eight
columns to rebuild one activity entry. That is the opposite of "all activities
in one column, all at once".

## Requested end state

- One full-width **Activity** column per employee.
- Every entry renders at once. No pagination, no collapse, no truncation.
- Each entry stacks its facts:
  - Activity and sub-activity, fully wrapped.
  - Project code and project name.
  - Date, actual hours and quantity.
- The employee header keeps the current totals: Rows, Assign MH, Actual MH,
  Total Qty.
- A sort control sits above the column: Newest first (default), Project, or
  Activity. A single column has no table headers to click, so sorting needs
  an explicit control.
- The column spans the content width. Cap the text measure at roughly 80
  characters per line so long lines stay readable.

## Implementation sketch

1. Replace the TanStack table in `EmployeeReportCard.tsx` with one ordered
   list. The component already has every row in `employee.rows` and computes
   the totals. No API change is needed.
2. Render each entry as a list item:
   - Line one: `activity_name` — `sub_activity_name`.
   - Line two: `project_code · project_name`.
   - Line three: `date · actual hours · quantity`.
   - Use the existing `formatDate` helper. Keep the effective daily
     attribution from `logged_activity_assignments`.
3. Keep assignment-level values correct. Assign MH and Unit/Qty currently
   print once per assignment through `isFirstRowOfAssignment`. Move those
   values to the entry only when the row starts the assignment, or keep them
   in the employee header totals. Do not repeat them on every day row.
4. Keep search, employee/project filters, date range and the "show empty"
   toggle in `src/app/reports/employee-report/page.tsx`. Only the card layout
   changes.
5. Render all rows at once. If a real payload is slow, add
   `content-visibility: auto` to list items. Use virtualization only after a
   measurement shows jank; never hide rows to make the list fast.

## Edge cases

- Long activity, project and employee names wrap. No ellipsis in the list.
- A project with many daily entries shows every entry on its own date.
- The same activity logged twice on one day shows two entries. They are
  distinct records, not duplicates.
- An employee with no rows keeps the current "No activities recorded" state.
- The employee header remains one group for screen readers, with the list
  labelled by the employee name.

## Open before coding

- One continuous column for the whole report, or one column per employee card?
  This proposal keeps one column per employee and stacks the cards vertically,
  which already matches the page's `space-y-3` layout.
- Should the eight-column table remain as an alternate view? If yes, add a
  view switch and keep both presentations tested.
- Do Assign MH and Unit/Qty belong in each entry or only in the header
  totals? The data must not be double-counted either way.

## Verification

- Update `src/components/reports/EmployeeReportCard.test.tsx` for the new
  structure and accessible names.
- Cover: many rows, long names, no rows, duplicate activity on one date, and
  assignment totals counted once.
- Check the report at 360 px, 768 px and 1440 px widths.
- Confirm the employee filters and totals match the API payload.
