# Payroll uses agreed Pay Bases and a Frappe-shaped monthly lifecycle

**Status: accepted; implemented through #497 (agreed pay terms #489/#490, Timesheet submission #491/#492, draft review #493, per-slip submission #494, corrections #495/#496, reopen #497).**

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
- After payment, the month is never reopened or repriced. An authorized payroll operator records a Payroll Correction against one **published, paid** slip and component. It creates a linked Additional Salary line for a later payroll month, applied once, shown separately with its source month. A correction never edits the original slip, its Timesheet, or its published figures. An unpaid submitted slip is still withdrawable by reopening its run, so it is corrected by reopening, not by a correction; this also keeps the correction's source foreign key out of the reopen path.
- A corrected addition may post as an extra earning; a recovery posts as a negative line. A slip whose net pay would be negative is not submitted, so an uncollected recovery stays pending with a named reason instead of paying a negative amount.
- Frappe validates a Salary Slip against an active Employee, so a former Employee's correction is not paid through a later payroll slip. It stays a pending finance-settled correction until Accent has a decided path for it.

This decision replaces ADR-0010's universal formula for months using these rules, and supersedes ADR-0008's rule that only a complete roster may finalize: submission is per slip with named unsubmitted failures, and the month is complete only when every eligible slip is submitted. It retains Accent's [recorded slip figures](0009-payroll-slip-figures-are-the-snapshot.md), [salary-use protection](0036-effective-dated-salary-revisions.md), [Work Period attribution](0038-timesheets-use-recorded-work-periods.md), and [frozen Project cost allocation](0016-project-employee-cost-from-recorded-payroll.md).

## Implementation (2026-12-08)

#491 ships the Employee's monthly Timesheet submission, the eligibility record the hourly stream will consume. `employee_timesheet_submissions` stores one append-only row per Employee, month, and version. Each row freezes the exact Payable Hours, the contributing assignments and entries, the submitting User Account, and the time. `submitted` is current; `superseded` was replaced before payroll used it; `payrolled` was recorded by a submitted Payroll Slip and is never changed by a later correction. A submission locks the Employee row and reads only effective Daily Entries; an unreadable payload or failed query is a named blocker, not zero. My Timesheet submits through `POST /api/me/timesheet`, and the admin Timesheet report shows the current version beside the Employee. Payroll (#492) consumes `loadMonthTimesheetSubmissions` and records use with `markTimesheetPayrolled`; pricing and slip submission are unchanged here.

#492 ships the hourly draft price: **Agreed Hourly Wage × Payable Hours** from
the latest `submitted` Timesheet version. The stored 4dp hours are used as-is
and money is rounded once, after the multiplication. A missing submission
prices a genuine zero without consuming a Timesheet; a `payrolled` version is a
named refusal, never a second price. The draft records the submission id,
version and Payable Hours for #493 stale detection, and the document, PDF and
Excel show the agreed wage and Payable Hours instead of the legacy CTC row.
Hourly readiness requires the agreed wage (not CTC); a legacy agreement keeps
CTC. Draft creation never marks a submission payrolled — the transition belongs
to per-slip submission (#494).

## Implementation (2026-12-08, #493)

Draft review is implemented on `ticket/493-draft-review`. Generation writes a
`priced_from` JSON snapshot on every slip: the selected agreement (id, source,
effective date, agreed terms), an hourly slip's Timesheet submission id/version
and 4dp Payable Hours, the employment window, and — for a monthly agreement —
the working-day proration plus the dated confirmed unpaid leave and holiday
dates it used. A legacy slip also records its Logged Hours.

The run read re-reads the month's current roster, Timesheet submissions, and
attendance once and compares each draft against its snapshot; only the affected
Employee's draft is marked stale, with reason codes shown in the run UI. A
stale draft refuses a line edit; recalculation is the action that replaces the
snapshot and clears it, and #494 must refuse submission while it stays stale.

The review API is `GET /api/payroll/slips/draft?id=` (payroll:read) and
`POST /api/payroll/slips/draft` (payroll:update) with `action: 'edit'` or
`'recalculate'` and a required reason. An edit moves exactly one stored earning
or deduction column and recomputes `total_earnings`, `total_deductions`,
`net_pay`, and `employer_cost` with `src/lib/money`; `total_employer_contributions`
stays as recorded. Recalculation updates the existing slip in place, never
inserts a second one, and records current agreement use. Both write a required
`payroll_audit_logs` row (`edit_component` / `recalculate`) with the reason and
before/after amounts. Neither writes to `employee_timesheet_submissions`,
`employee_attendance`, or `employee_salary_profile`. The #493 migration adds
`payroll_slips.priced_from` and widens the audit enums for the actions and
entities #493–#497 share.

## Implementation (2026-12-08, #494)

Per-slip submission replaces Finalize. `POST /api/payroll/runs/submit { month }`
(`payroll:update`) takes the month's run lock, re-reads the roster and slips,
and attempts every eligible draft slip in its own `SAVEPOINT`. A successful
slip sets `payroll_slips.submitted_at/submitted_by`, freezes only its own
Project allocation through `freezeSlipAllocation`, records Salary Use
Protection, marks its submitted Timesheet version `payrolled` on the caller's
connection (`markTimesheetPayrolled({ ..., db })`), and writes a required
`submit` audit row. Any postcondition failure rolls that savepoint back and
names the slip; other slips still submit.

The run is `processing` while any expected slip is unsubmitted and `finalized`
only when every expected roster member has a submitted slip and no draft slip
is left in the month; completion saves the validated roster. An expected
Employee whose employment dates or pay agreement still need review is named in
the unsubmitted list with that reason, so omission cannot complete the month
(#486). Publication is
per slip (`submitted_at IS NOT NULL OR no run row`), so drafts stay private and
historical no-run slips stay visible. Per-slip payment requires submission and
a finalized run; bulk payment requires every slip submitted. Reopen still
accepts only a finalized/paid run with no paid slip and clears submission so
publication is withdrawn; full cancel-and-redo with un-payrolling, allocation
reversal, and slip deletion is #497.

## Implementation (2026-12-08, #497)

`POST /api/payroll/runs/reopen { month, reason }` (`payroll:update` plus
super-admin) is the cancel-and-redo. It accepts a `processing` or `finalized`
run (and a legacy stored `paid` row) while no slip is paid and the financial
month is open. A blank reason is a `400`; a paid slip and a closed month are
`409` refusals before any write.

Inside one transaction under the run row lock the command snapshots the slips
`FOR UPDATE`, then writes a **required** `reopen` audit row carrying the prior
run, its latest saved roster version, and every removed slip's full figures and
provenance. It un-payrolls each linked Timesheet version back to `submitted`
through `unpayrollForSlip({ ..., db })` (audited per slip) so the RESTRICT
foreign key allows deletion. It appends one `reopened`
`payroll_allocation_events` row per slip with the full allocation/share
snapshot and removes those rows. `deleteReopenedSlips` then deletes the month's
slips — withdrawing publication — and the run returns to a cleared draft
(`processed_*`, `finalized_*`, all five totals). Salary Use Protection and saved
rosters survive. `deleteReopenedSlips` is the stable seam where #496 releases
Additional Salary application rows/status and any correction linkage before the
DELETE. This migration widens the allocation-event command enum with `reopened`.

## Implementation (2026-12-08, #495)

A Payroll Correction is recorded against one **published, paid** Payroll Slip and
one supported earning/deduction column, with a required reason and evidence.
Publication uses the shared `isSlipPublished(slip, run)` seam: a submitted
slip, a grandfathered slip with no Payroll Run, or a legacy slip linked to a
finalized/paid run published before #494 (whose `submitted_at` is NULL). The
`payment_status = 'paid'` check is separate and required: a submitted but unpaid
slip belongs to a run a super-admin may still reopen, which deletes the slip,
and `payroll_corrections.payroll_slip_id` is RESTRICT. The command therefore
refuses an unpaid slip with `slip_not_paid`; the UI offers the form only for a
paid slip. The command locks only the source slip, reads (never writes) the
Employee, and never touches the slip's figures, Timesheet, attendance, Salary
Profile, allocation, or run. A correction source is never deleted or detached:
slip deletion refuses it.

`POST /api/payroll/corrections` (`payroll:update`) creates `payroll_corrections`
and its one `payroll_additional_salaries` line in the same transaction, under a
unique idempotency key; replaying the key returns the original correction. The
amount is a signed delta to the named component, so an earning `-500` recovers
₹500 and a deduction `-500` refunds ₹500; `correctionNetEffect` converts it to a
net-pay effect for #496. The line targets the earliest calendar month strictly
after the source month with no run or a draft run and no financial close, and
that month is recorded on both rows. `GET /api/payroll/corrections`
(`payroll:read`, default `status=pending`) is finance's queue, and the admin
slip listing carries each slip's `corrections` array.

A former/inactive Employee (soft-deleted, non-active status, or exited before
the destination month) still gets the correction and line, but the line is
`settlement_state = 'finance_settlement'` with a named reason and stays
`pending`; no later payroll run may reserve or attach it. A correction against
a draft slip is refused, and the source month is never reopened or repriced.
#496 selects only lines with `status = 'pending'` and
`settlement_state = 'payroll'`, reserves `reserved_slip_id` exactly once while
drafting, and on submission inserts `payroll_slip_adjustments`, sets
`status = 'applied'` with `applied_slip_id` (one destination slip may carry
several corrections), updates the correction to `applied`, and audits
`apply_additional_salary` atomically. Reservation rebuilds the draft's totals
from its component columns plus the recorded lines, so retries and
recalculations cannot double-add. Reopen and slip deletion release the
reservations/applications on the caller's transaction before the slip is
removed. The inactive-Employee guard applies only to a line the slip includes or
should have included; a leaver's normal final slip still submits. A line whose
net effect would make the slip negative stays unsubmitted with a named reason.

## Implementation (2026-12-08, #486 partial recovery)

Submission now builds its complete flag from the expected roster, not only the
priceable subset. `payrollSubmissionState` and `submitPayrollRun` iterate every
roster member; one without a submitted slip and outside the eligible set is
named with its readiness reason (`salary_profile_missing`,
`employment_dates_missing`, and so on) and fix link. A roster member the
employment rule placed in `excluded` was never expected and does not block.

A `processing` run stays closed to slip deletion but open to Generate. The
month's run row is still the only lock, and every generator refuses or skips an
existing slip, so Generate can add the Employee's missing draft after their
agreement is fixed without repricing the slips already submitted. Draft review
also stays open on a `processing` run and lists only unsubmitted drafts.
`draft`, `finalized`, and `paid` behavior is unchanged.
