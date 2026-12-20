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

## Amendment for the client salary sheet (2026-12-17)

This supersedes both the original two-hour attendance gate and the earlier
payroll-only amendment above. The client's October 2026 salary sheet prices
overtime as `ROUND(2 × (Basic + DA) / (Total Days × 8) × OT Hours, 0)` and
records every overtime hour. The attendance grid and payroll preview now
follow that rule uniformly:

- every hour past 8h/day is payable overtime (no 2-hour minimum); the entry
  modal writes and derives 1h overtime as well as longer days;
- the attendance grid's OT amount and new monthly Payroll Slips use
  `2 × (Basic + DA) ÷ (days in month × 8) × OT hours`, rounded half-up to
  whole rupees;
- ADR-0040's monthly overtime rule records the full implementation, including
  the named `overtime_basic_da_missing` blocker when Basic + DA evidence is
  absent.

Historical Payroll Slips keep their stored figures (ADR-0009). The timesheet
report remains the worked-hours truth.
