# Attendance OT gate (>2h) coexists with timesheet worked-hours OT

The timesheet report counts every minute past 8h (`max(0, logged − std)`); the attendance grid pays OT only when the daily excess exceeds 2h. We keep both: the gate is the payability filter, the report is the worked-hours truth, and the grid column is labeled "Payable OT (>2h)" so the two numbers stop looking like a bug.

Considered: removing the gate to mirror the report. Rejected because it silently inflates payroll — every 30-minute late stay would become payable.

## Amendment for payroll pricing (2026-12-13, #503)

The two-hour gate above is retained only as an attendance-grid display rule
("Payable OT (>2h)", and the company sheet's OT Hours, which are current
attendance figures that never change pay). It never prices a Payroll Slip.
For newly priced slips under ADR-0039/ADR-0040, identifiable worked time
prices as Daily Overtime instead: every minute past the first 480 minutes of
a Timesheet day at the full explicit Overtime rate, with no two-hour
threshold and no netting across days (#507/#509, priced in new drafts from
#510). Historical Payroll Slips keep their stored figures (ADR-0009). This
resolves the earlier ambiguity in favour of the report's worked-hours truth
for pricing, once HR time review has accepted the minutes.

