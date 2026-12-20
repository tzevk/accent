# Payroll uses agreed Pay Bases and a Frappe-shaped monthly lifecycle

**Status: accepted design decisions, as amended 2026-12-13 (#503).**

Accent remains the only writer of Salary Profiles, Work Periods, Payroll Runs, and Payroll Slips. The monthly lifecycle follows Frappe HR: build a roster, create draft Payroll Slips, review and edit the drafts, submit them, then pay. Keep Accent's sources of truth: dated Salary Profiles supply the terms, and Timesheets supply Payable Hours. Do not add a second payroll system or copy Frappe's source.

## Agreed pay and cutover

- The dated Salary Profile records the Pay Basis and its agreed amount. Employee Type, Employment Term, and Client Deployment do not choose how pay is earned.
- Monthly pay starts from Agreed Monthly Gross, not CTC or Logged Hours. Recurring allowances are part of that agreed gross. Prorate for joining, leaving, or confirmed unpaid leave using the HR working-day calendar. Missing punches alone do not reduce pay.
- Hourly pay is Agreed Hourly Wage × Payable Hours. Do not back-solve the wage from CTC or use a client billing rate. Keep gross, employee deductions, net pay, and employer contributions distinct.
- Start at an explicitly selected, unused payroll month with reviewed agreement terms. Do not infer those terms from legacy labels or amounts. Earlier months keep their existing rules and recorded figures.

## Roster (Frappe "Get Employees")

- The Payroll Run starts as a draft for one month. Its roster is every Employee whose employment overlaps the month, across both pay streams, with the covering Salary Profile selected.
- An Employee with no covering agreement, an unusable agreed amount, or uncertain employment dates is listed as excluded with the reason and a link to the input. Selection never silently omits a candidate and never invents terms.
- An existing Payroll Slip for the Employee and month blocks a duplicate. The roster reports it as already created instead of overwriting it.

## Draft Payroll Slips (Frappe "Create Salary Slips")

- Create Payroll Slips only for ready roster members, after the month ends in IST. Preview any month without saving.
- An hourly Employee uses only submitted Timesheets for the month. A Timesheet can back the wage of one Payroll Slip only. A submitted Timesheet whose wages reached a finalized slip is marked payrolled and cannot be paid again.
- The draft slip shows its Pay Basis, agreement provenance, Payable Hours, recorded work behind those hours, and the amounts derived from them. A genuine zero shows as zero; a failed or unavailable read blocks the Employee instead of paying zero.
- Payroll may edit a draft slip's earning or deduction line, or recalculate the draft from current inputs, with a reason. The review records the prior and new amounts. A draft edit never changes the Timesheet, attendance, or the Salary Profile.
- A pay-relevant source change makes the affected draft stale. The affected Employee is flagged and must be reviewed again; unrelated drafts remain reviewable.

## Submission and payment (Frappe "Submit Salary Slips" → "Make Bank Entry")

- Submission attempts each eligible draft slip in its own savepoint. A slip that fails, including one whose net pay would be negative, stays unsubmitted with a named reason while other slips submit. The run reports submitted and unsubmitted lists instead of a partial month as complete.
- A submitted slip is the recorded Payroll Slip. Submission freezes Project cost allocation and records Salary Use Protection in the same transaction as the slip transition.
- The Payroll Run is complete when every eligible roster member has a submitted slip. Payment is a separate action recorded per slip. The run reads paid only when every slip is paid.
- Employee self-service publishes a slip only after its submission. Drafts stay private to payroll readers.

## Corrections (Frappe "cancel Payroll Entry" and "Payroll Correction")

- While nothing is paid, a super-admin may reopen the run. Reopen cancels the linked draft and submitted slips, withdraws employee publication, reverses the frozen allocation, and returns the month to draft. The audit record keeps the prior run summary, roster version, and each removed slip's recorded figures and provenance. Salary Use Protection survives.
- Reopen is refused once any slip is paid. If an Accent financial close blocks the allocation reversal, the reopen is refused until that close is revised; Accent does not cancel a financial close to repaint payroll.
- After payment, the month is never reopened or repriced. An authorized payroll operator records a Payroll Correction against one published slip and component. It creates a linked Additional Salary line for a later payroll month, applied once, shown separately with its source month. A correction never edits the original slip, its Timesheet, or its published figures.
- A corrected addition may post as an extra earning; a recovery posts as a negative line. A slip whose net pay would be negative is not submitted, so an uncollected recovery stays pending with a named reason instead of paying a negative amount.
- Frappe validates a Salary Slip against an active Employee, so a former Employee's correction is not paid through a later payroll slip. It stays a pending finance-settled correction until Accent has a decided path for it.

This decision replaces ADR-0010's universal formula for months using these rules, and supersedes ADR-0008's rule that only a complete roster may finalize: submission is per slip with named unsubmitted failures, and the month is complete only when every eligible slip is submitted. It retains Accent's [recorded slip figures](0009-payroll-slip-figures-are-the-snapshot.md), [salary-use protection](0036-effective-dated-salary-revisions.md), [Work Period attribution](0038-timesheets-use-recorded-work-periods.md), and [frozen Project cost allocation](0016-project-employee-cost-from-recorded-payroll.md).

## Amendment: delivered workflow narrows this design (2026-12-13, #503)

The paragraph above is historical design. What #503 delivered, and what
replaces the parts it changes:

- **Delivered:** explicit Pay Basis terms on the existing Salary Profiles
  table (#504, ADR-0040); the whole-month roster review across both streams
  with named blockers and partial months (#506); HR time review with no
  Employee submission (#505, ADR-0040); monthly payable-days (#508) and
  hourly/Daily Overtime (#509) pricing; draft generation with a version-1
  calculation snapshot, explicit per-Employee **Regenerate** for stale
  drafts, and named per-Employee failures that never block valid colleagues
  (#510); recorded-slip readers, employee view and exports showing stored
  figures, February Professional Tax included (#513); whole-month
  finalization under the run lock rechecking both streams, stale drafts,
  unresolved inputs and missing slips, freezing the roster once (#514);
  and signed Payroll Adjustments from paid slips into a later month (#515).
- **Not adopted as written:** submitted Timesheets (HR confirms time inside
  Accent instead); per-slip submission in savepoints with submitted/
  unsubmitted lists — Accent keeps ADR-0008's one whole-month finalization,
  so no eligible Employee is overlooked and a month is never partial;
  free editing of draft earning/deduction lines — a draft changes only by
  explicit Regenerate, or for an unpaid month by super-admin Reopen, then
  delete/regenerate, never silently; and "Make Bank Entry" — payment is
  dated recording only, with no bank transfers.
- **Reopen does not cancel slips.** Reopen returns an unpaid run to draft
  with its saved rosters retained as history; HR then deletes or regenerates
  the affected drafts explicitly. It remains refused once any slip is paid.
- **Corrections are Payroll Adjustments, not Additional Salary lines**
  (see GLOSSARY.md). A former Employee's correction is never priced into
  another Employee's slip: the destination reads unavailable and stays
  visible for resolution, as this record anticipated.

