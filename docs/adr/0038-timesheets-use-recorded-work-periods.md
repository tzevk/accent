# Timesheets use recorded Work Periods

**Status: accepted.**

Accent originally recorded only a work date and duration. ERPNext Timesheets need actual start and end times. My Project Activities records Work Periods with these times and derives Logged Hours from them. Keep historical duration-only entries as recorded unless explicitly deleted. Never infer their times or use project estimates as Logged Hours.

## Amendment (2026-12-08): backdated self-service Work Periods

The today-only self-service rule blocked missed logging and ordinary corrections, so it is superseded. The stored fields and API request fields stay the same; only the accepted date range changes.

- An owner on the Project's current team can record or correct a canonical Work Period on a past or current IST date. A new self-service entry defaults to today's IST date, and the owner can choose an earlier **Work Date (IST)**.
- A new self-service entry uses the chosen date for both endpoints. A self-service edit keeps each endpoint's recorded day offset from Date Completed, so an overnight period stays overnight, and shifts both endpoints when the work date changes.
- Future work dates and future end times remain rejected. End must follow Start, self-service descriptions remain required, and overlapping periods for one Employee remain rejected across all Projects.
- Canonical writes still require an active User Account–Employee link, ownership, current Project Team membership, and the existing manager scope. The Employee row lock and one command transaction still serialize concurrent saves.
- Corrections keep the Employee recorded on the Work Period; a self edit does not reattribute it to another Employee.
- Historical duration-only Daily Activity Entries stay uneditable. Their owner can delete them on an active Project where they are still on the team, using the entry revision. That delete does not require an Employee link; canonical Work Period deletion still does.

## Recording and corrections

- One row is one Work Period. Add requires a Project, Activity, Sub-activity, Start, and End. Offer **No sub-activity** only if the selected Activity has none.
- Employees can log the same Project Activity again in a separate row. They record work after the period ends, even if the Activity is still In Progress. Accent calculates duration from the endpoints.
- Require a User Account linked to an Employee. Reject overlapping Work Periods for that Employee across all Projects, even when two saves arrive together. Allow periods that touch at an endpoint. Older duration-only logs have no endpoints to check.
- Use India Standard Time (`Asia/Kolkata`). Employees on the Project's current team can add or edit their own canonical Work Periods for past or current IST dates. Their User Account must link to an active Employee. For edits, the period keeps its recorded Employee. Reject a future Work Date or end time. The dashboard defaults **Work Date (IST)** to the current date and keeps the date a draft was opened on. See the amendment above.
- Authorized Project editors can record older Work Periods or correct existing Work Periods in the project editor. For a new entry, use the active User Account's linked active Employee. Corrections keep the Employee recorded on the Work Period. The same overlap rule applies. Saving an unrelated change from a stale project form must not erase a Work Period.
- Employees can delete their own Work Periods and historical Daily Activity Entries on Projects where they can still contribute. Deletion removes the entry from app views and Logged Hours, and preserves the original entry for database administrators. Historical Daily Activity Entries cannot be edited.

## Dates and totals

- My Project Activities opens on all recorded history and loads more rows as Employees scroll. An IST month or inclusive date range narrows the history. Employees can edit and delete their own canonical Work Periods while they remain on the Project's current team. Historical duration-only Daily Activity Entries cannot be edited, but their owner can delete them on the current team with the entry revision, even without an Employee link.
- An existing or manager-recorded overnight period stays one record. Credit elapsed time to each date it covers. For example, Monday 22:00–Tuesday 02:00 gives each day two hours.
- Show a Work Period in each selected range it overlaps. Range totals count only its elapsed time inside that range. Keep one quantity on Date Completed, which defaults to the period's end date. Count that quantity only when Date Completed is inside the range. The Project editor still uses Monday–Sunday weeks.
- Keep estimates separate. [ADR-0010](0010-hours-logged-pay-basis.md) still governs current Accent payroll. This decision does not rewrite recorded Payroll Slips or decide the Frappe payroll handoff, ID mapping, or sync.
