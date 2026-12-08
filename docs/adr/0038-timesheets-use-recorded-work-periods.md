# Timesheets use recorded Work Periods

**Status: accepted.**

Accent originally recorded only a work date and duration. ERPNext Timesheets need actual start and end times. My Project Activities records Work Periods with these times and derives Logged Hours from them. Keep historical duration-only entries as recorded unless explicitly deleted. Never infer their times or use project estimates as Logged Hours.

## Recording and corrections

- One row is one Work Period. Add requires a Project, Activity, Sub-activity, Start, and End. Offer **No sub-activity** only if the selected Activity has none.
- Employees can log the same Project Activity again in a separate row. They record work after the period ends, even if the Activity is still In Progress. Accent calculates duration from the endpoints.
- Require a User Account linked to an Employee. Reject overlapping Work Periods for that Employee across all Projects, even when two saves arrive together. Allow periods that touch at an endpoint. Older duration-only logs have no endpoints to check.
- Use India Standard Time (`Asia/Kolkata`). Employees can add or edit their own Work Periods only when Start, End, and Date Completed all fall on the current date. For edits, the saved and replacement periods must both qualify. Reject a future end time. The dashboard takes the current date automatically.
- Authorized Project editors can record older Work Periods or correct existing Work Periods in the project editor. For a new entry, use the active User Account's linked active Employee. Corrections keep the Employee recorded on the Work Period. The same overlap rule applies. Saving an unrelated change from a stale project form must not erase a Work Period.
- Employees can delete their own Work Periods and historical Daily Activity Entries on Projects where they can still contribute. Deletion removes the entry from app views and Logged Hours, and preserves the original entry for database administrators. Historical Daily Activity Entries cannot be edited.

## Dates and totals

- My Project Activities opens on all recorded history and loads more rows as Employees scroll. An IST month or inclusive date range narrows the history. Employees can delete, but cannot edit, their older entries.
- An existing or manager-recorded overnight period stays one record. Credit elapsed time to each date it covers. For example, Monday 22:00–Tuesday 02:00 gives each day two hours.
- Show a Work Period in each selected range it overlaps. Range totals count only its elapsed time inside that range. Keep one quantity on Date Completed, which defaults to the period's end date. Count that quantity only when Date Completed is inside the range. The Project editor still uses Monday–Sunday weeks.
- Keep estimates separate. [ADR-0010](0010-hours-logged-pay-basis.md) still governs current Accent payroll. This decision does not rewrite recorded Payroll Slips or decide the Frappe payroll handoff, ID mapping, or sync.
