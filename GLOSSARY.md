# Accent

Accent is a CRM and HR platform for leads, projects, and monthly payroll for payroll and contract staff.

## Language

**Lead**:
One potential project enquiry from a person or company. Separate project needs are separate Leads, even when they share a company or contact.
_Avoid_: Company, Contact, Customer

**Lead Conversion**:
The handoff of a Lead into a linked Proposal when that Proposal is created. Conversion does not mean the Proposal is accepted or a Project starts.
_Avoid_: Sale won, Proposal acceptance, Project start

**Qualified Lead**:
A Lead with a named contact, a usable phone number or email address, and a clear project need. Confirmed budget and timing are not required for Lead Conversion.
_Avoid_: Won lead, Converted lead

**Lead Stage**:
A Lead's qualification progress: New, Attempting Contact, Connected, Qualified, Nurture, Disqualified, or Converted. Proposal negotiations and sale outcomes are not Lead Stages.
_Avoid_: Call outcome, Proposal stage

**Nurture Lead**:
A Lead that is not ready to proceed now but remains suitable for a future follow-up.
_Avoid_: Lost lead, Disqualified lead

**Disqualified Lead**:
A Lead that is not suitable to proceed, with a recorded reason. One unanswered or failed call does not establish disqualification.
_Avoid_: Failed call, Lost proposal

**Lead Owner**:
The one person accountable for a Lead and its next follow-up. Other permitted people can record activities; a Lead without an owner belongs to the intake queue.
_Avoid_: Sole editor, Activity author

**Lead Activity**:
One recorded piece of work on a Lead: a call, an email, a meeting, or a note. An activity keeps the time it happened, the time it was recorded, and the person who recorded it. A scheduled next action is work, not an activity, until it happens.
_Avoid_: Follow-up, Task, Timeline entry

**Call Outcome**:
What happened during a call: Connected, No Answer, Busy, Voicemail, or Wrong Number. It is not the status of the work and not the Lead Stage.
_Avoid_: Task status, Lead Stage, Call note

**Lead Next Action**:
The dated next step of a Lead. Attempting Contact, Connected, Qualified, and Nurture need one; New, Disqualified, and Converted do not.
_Avoid_: Follow-up date column, Reminder, Proposal revision

**Lead Correction**:
A recorded repair of a Lead activity. It keeps the previous values, the reason, the person who corrected it, and the time. A corrected activity stays one activity.
_Avoid_: Edit, Deletion, Overwrite

**Lead Intake**:
The recording of new Leads in Accent during a period. It measures system entry, not when the enquiries actually arrived.
_Avoid_: Leads received, Actual arrivals

**Enquiry Date**:
The stated date of a Lead's enquiry, which can be unknown or corrected. It is distinct from the date the Lead was recorded.
_Avoid_: Record creation date, Verified receipt date

**Lead Outreach**:
A completed call, email, or meeting for a Lead. A note or scheduled next action is not outreach, and outreach does not necessarily establish contact.
_Avoid_: Successful contact, All recorded work

**Lead Intake Cohort**:
The group of Leads first recorded during the same reporting period. Their later progress belongs to that group, even when it happens outside the intake period.
_Avoid_: Leads worked in period, Enquiries dated in period

**Lead Cohort Conversion Rate**:
The share of a Lead Intake Cohort with an evidenced Proposal handoff by the stated observation time. It is not the number of handoffs in a period divided by that period's new Leads.
_Avoid_: Sales win rate, Period conversion ratio

**Employee**:
A current or former employee of the company, represented by an employment record. An Employee may have a User Account, but does not need one.
_Avoid_: User, Staff, Resource

**User Account**:
The identity a person uses to access and work in Accent. Disabling a User Account does not end employment or change ownership of recorded work.
_Avoid_: Employee, Login (when meaning the identity)

**Employee Type**:
The employment category on the Employee record, `employees.employee_type`: `Payroll`, `Contract`, `Deputation`, `Permanent`, `Intern`, or NULL (never set). A directory grouping — how the person is filed in the company — and not a pay instruction: the pay stream an Employee is paid through is their Salary Type, which lives on the Salary Profile, and payroll decides stream membership there (ADR-0015). The Attendance report and the Employee Utilization report are the readers that filter on this field (`employee_type = 'Payroll'`), which is why a `Deputation` or unset employee never appears on their rosters: Attendance uses the as-of-today roster, Utilization the Payroll Roster scoped to the viewed month by the employment window. The field is read as of today — never time-traveled — so a retyped employee is not re-filed in past months.
_Avoid_: Employment status, Worker type, Salary Type

**Payroll Roster**:
The set of Employees a workforce report covers — live Employee records (`isDelete = 0`) with `employee_type = 'Payroll'`. The Employee Utilization report scopes it to the viewed month: the employment window must intersect that month, so a leaver stays visible in the months they worked and a joiner is absent before they joined. The window's evidence bounds are the min/max across all four dated sources — `employee_attendance`, Logged Hours, `user_screen_time` and `user_activity_logs` (the last two mapped through the user account) — not a source-priority chain; `status` never disqualifies there, and the non-Payroll/unset employees considered for the month are counted in an exclusion disclosure (bucketed by Employee Type value, absent when nothing was dropped) rather than silently hidden. The Attendance report keeps the as-of-today variant — `status = 'active'` on top of the live Payroll type (ADR-0015). Neither roster reads Salary Type: an Employee with no Salary Profile is still on it.
_Avoid_: Active employees, Payroll staff (when meaning this roster), Headcount

**Salary Type**:
The pay-agreement category: monthly, hourly, daily, contract, lumpsum, or custom. Contract selects the Contract pay stream; every other supported category selects the Payroll stream. The Employee's Salary Profile determines this category, not their Employee Type. An eligible Employee without a covering Salary Profile remains a payroll-completeness issue and prevents finalization. An unsupported stored value remains readable; changing it requires deliberately choosing a supported type, never a silent conversion.
_Avoid_: Employee Type, Employment status, Pay type

**Pay Basis**:
The agreed method for earning pay recorded on the dated Salary Profile: `monthly` for Monthly earnings, or `hourly` for an Hourly wage. It is chosen independently of Salary Type, Employee Type, Employment Term and Client Deployment, and neither amount is ever inferred from CTC or a legacy amount. An agreement with no Pay Basis is legacy: its pay terms are missing until HR records them.
_Avoid_: Salary Type, Employee Type, Contract (when meaning a pay formula)

**Monthly earnings**:
The agreed earnings for a full payable month on a monthly Pay Basis agreement. Recorded explicitly on the Salary Profile; never worked out from CTC.
_Avoid_: CTC, Gross, Salary (ambiguous)

**Hourly wage**:
The agreed wage for one payable hour on an hourly Pay Basis agreement. Recorded explicitly on the Salary Profile; never worked out from CTC÷hours or a client billing rate.
_Avoid_: Hourly rate (when meaning the stored legacy reference), CTC-derived rate

**Daily Overtime**:
Every minute past the first eight hours of a Timesheet day is eligible overtime; there is no two-hour minimum. Never combine days to qualify. For hourly staff, overtime minutes earn the explicit Hourly wage. For monthly staff, the client salary sheet rate is `2 × (Basic + DA) ÷ (days in month × 8)` per hour, and the month's overtime amount is `ROUND_HALF_UP(rate × overtime hours, 0)` (whole rupees), paid on top of monthly earnings. Missing Basic + DA evidence blocks the draft (`overtime_basic_da_missing`) instead of being inferred.

**Payable Hours**:
Worked time, counted in minutes, that HR time review accepts for pricing: Logged Hours minutes from Effective Daily Entries, plus Attendance Record fallback minutes (present = the standard day, half day = half the standard day, plus recorded attendance overtime) that HR has confirmed. A missing or unavailable day has no Payable Hours (`null`) until HR records a Confirmed Zero; it is never silently zero. For payroll pricing, Payable Hours split per day at a fixed 480 minutes (8 hours) for both Pay Bases, and every minute past 480 is Daily Overtime; the Salary Profile standard daily hours do not move that split. They may differ from unconfirmed Logged Hours and from customer-billable hours.
_Avoid_: Logged Hours (when meaning hours approved for pay), Billable hours, Submitted timesheet hours

**Payable Days**:
Calendar days inside the clipped employment window that count toward monthly earnings under the salary-sheet rule: present days, paid leave, the worked half of a half day, weekly offs and holidays count; unpaid leave, authored absence and the unpaid half of a half day do not. The denominator is the month's total calendar days (`Days Paid ÷ Total Days`). A working day with no Attendance Record has no Payable Days (`null`) until attendance is recorded; low project hours alone never reduce Payable Days. Overtime minutes are not Payable Days.
_Avoid_: Present days (when meaning the payable denominator), Logged Hours, CTC days

**Payroll Time Review**:
HR's per-day confirmation of uncertain time before pricing — accepting attendance fallback minutes or recording a genuine zero. Each confirmation stamps the confirmer, the time, the accepted minutes, and a fingerprint of the underlying attendance and project inputs (`payroll_time_reviews`); when those inputs change, the confirmation is stale and the day needs review again. There is no Employee submission step: review is an HR-side payroll readiness action under payroll permissions (ADR-0040).
_Avoid_: Timesheet submission, Timesheet approval, Employee sign-off

**Confirmed Zero**:
An HR-recorded decision that a day with missing or unavailable time genuinely has no payable worked minutes, so the day prices at zero with evidence instead of blocking the month. An unrecorded absence of data is missing time, never a Confirmed Zero.
_Avoid_: Missing time, Zero hours (when unrecorded), Default zero

**Tax Period**:
The India financial year (April 1 to March 31) a payroll month belongs to. Income tax for a month is projected over the remaining sub-periods of its Tax Period, including the current month, so the same earnings price differently in April (twelve sub-periods left) and March (one). Prior taxable earnings and tax deducted are always scoped to the Tax Period, never to the calendar year.
_Avoid_: Calendar year, Financial year (when meaning the company books), Payroll month

**Income Tax Evidence**:
The figures a slab-priced Income Tax deduction is calculated from for one Tax Period: opening taxable earnings and tax deducted till date (recorded Payroll Slips in the period plus the HR-reviewed opening row covering earlier months), other-source income, and the applicable tax slab. Every figure is explicit, missing or unavailable — an explicit zero is evidence, a missing figure blocks the affected draft by name, and nothing defaults to zero. Zero tax requires an explicit decision: an explicit TDS percentage of zero, explicit zero opening figures, or a reviewed exemption for the period (selecting a slab overrides the exemption). HR records or corrects the opening figures before generation; changing them afterwards stales the saved draft without repricing it.
_Avoid_: TDS percentage (when meaning the slab evidence), Tax history (unrecorded), Opening balance (when meaning anything else)

**Employment Term**:
Whether employment is ongoing or limited to an agreed period. A fixed term does not determine the Pay Basis.
_Avoid_: Salary Type, Pay Basis

**Office Contract Pay**:
The fixed monthly salary Accent agrees with a Contract **Employee** for office work. Only calendar days outside the contract reduce it, not attendance.
_Avoid_: Deputation Pay, hourly wage

**Client Deployment**:
An **Employee**'s assignment to one client project from a start month through an optional end month, called deputation at Accent. An employee in either pay stream can be deployed, but cannot mix office work and deputation or have two deployments in one month.
_Avoid_: Contract (when meaning deployment), Salary Type

**Client-Confirmed Hours**:
The client's monthly total for one **Employee** on a **Client Deployment**, including approved overtime. These hours determine pay and billing once, without adding internal timesheet hours or reapplying the office overtime rule.
_Avoid_: Office attendance, estimated hours

**Deputation Pay**:
The **Client-Confirmed Hours** accepted by HR multiplied by the hourly wage in the **Salary Profile** for the work month. A missing client report is not a confirmed zero, and the **Client Billing Rate** does not determine pay.
_Avoid_: Client billing, project margin

**Client Billing Rate**:
The amount a client owes Accent per hour for a specific **Employee** on a **Client Deployment**. It can change independently of employee pay from the first of a month.
_Avoid_: Employee hourly wage, company cost

**Deputation Billing Close**:
Finance's confirmation of the amount owed by a client for a project and work month, based on the hours and rates for that month. It is separate from payroll finalization and does not issue an invoice.
_Avoid_: Invoice, payroll finalization

**Client Payment Receipt**:
Finance's confirmation that a client has fully paid for a project and work month. It releases the matching **Deputation Pay** for payment but does not record payment to the employee.
_Avoid_: Deputation payout, billing close

**Salary Profile**:
The Employee's dated pay agreement for a period — explicit monthly CTC, Salary Type, explicit Pay Basis terms (Monthly earnings or Hourly wage) when recorded, standard daily hours, supported earnings/deduction/applicability settings, leave entitlement and loan/advance instructions. The input to payroll. Canonical table is `employee_salary_profile`; a legacy Salary Structure is a read-only fallback only when no canonical agreement covers the period. Stored `gross`, `gross_salary` and `contract_amount` are legacy references, not the agreed CTC, and absent Pay Basis terms stay missing rather than being inferred from any stored amount.
_Avoid_: Salary Structure, Compensation, Package, Gross

**Salary Revision**:
A dated successor Salary Profile that preserves the agreed terms for its period. Revisions retain earlier agreements and leave recorded Payroll Slip amounts unchanged. Current, Scheduled and Previous are date-derived classifications; Cancelled follows retained cancellation state. They are not instructions to deactivate older rows, and Previous/Cancelled agreements are read-only. An unused Scheduled revision can be cancelled with retained evidence and restored predecessor coverage.
_Avoid_: Salary overwrite, Salary Structure, Salary Correction

**Salary Correction**:
A fix to mistaken values in a newly saved, unused Salary Revision, not a change to the Employee's agreed salary and not a hike. It keeps the same agreement identity and records before/after terms; ordinary editing stops once payroll uses the agreement or its month.
_Avoid_: Salary hike, New salary agreement, Salary Revision

**Salary Use Protection**:
Durable Employee/month/source-qualified-agreement evidence that committed payroll generation or finalization has priced the agreed terms, so that month cannot be silently repriced. It survives deleting a draft Payroll Slip, reopening a run and cancelling another agreement. Unknown-month evidence blocks every salary timeline write for that Employee; conflicting or ambiguous evidence blocks writes in the affected range, rather than being treated as unused.
_Avoid_: Payroll Run lock, Audit log, Salary snapshot

**Salary Structure** (legacy):
An earlier 25-column pay agreement in `salary_structures` (+ `salary_structure_components`). Superseded by Salary Profile; kept as a read-only, period-effective fallback when no canonical agreement covers the period. Do not write new rows from the payroll UI or convert legacy terms into invented canonical history.
_Avoid_: Salary Profile (when meaning the legacy table)

**Payroll Slip**:
A computed monthly instance for one employee and month (YYYY-MM-01) — earnings, deductions, net pay, employer cost, attendance snapshot, and the basis it was priced with: CTC, Basis Hours, Hourly Rate and Logged Hours on historical slips; explicit Pay Basis terms, Payable Days or reviewed Payable Hours, statutory and tax evidence, and any signed Payroll Adjustment included once on new slips (calculation snapshot version 1). New slips also record the source-qualified Salary Profile agreement identity and Salary Type they were priced from; committed generation or finalization records Salary Use Protection. Stored in `payroll_slips` (UNIQUE month+employee), produced by `computePayroll`/`generatePayrollSlip`. The employee's own view of them is "My Payroll Slips". It is a snapshot: every reader shows its stored figures — including a February Professional Tax that is not ₹300 — (`slipFigures`), a later Salary Profile revision never re-prices a past month, and only the month's DA Component Rate stays authoritative (ADR-0009).
_Avoid_: Payslip, Salary Slip, Payroll Record — the self-service path segment `/api/me/payslips` is a kept exception (a URL, not a name for the entity)

**Payroll Adjustment**:
A signed, traced correction recorded against one existing paid Payroll Slip for the same Employee, with a reason, an actor and a later target month. It prices once into that Employee's Payroll Slip for the target month, shown separately with its source slip and reason; the original paid slip is never rewritten. A target month that cannot receive it (departed or not-yet-joined Employee, locked or already-paid month) stays visible as unavailable for resolution instead of being dropped or priced twice on a retry.
_Avoid_: Payroll Correction (when meaning the traced signed record), Arrears (unrecorded), Slip edit

**Payroll Run**:
The month-level lifecycle record for one pay period (month/year) — starts `draft`, becomes `finalized`, which locks its slips against regeneration; finalization rechecks both pay streams, stale drafts, unresolved inputs and missing slips under the run lock, names each blocker, then freezes the roster and publishes the whole month once. Payment is recorded per slip with a date, individually or for the whole month; Accent records payment and makes no bank transfers. Only a super-admin can reopen a finalized run, and only while no slip in the month is `paid`. Payment is tracked per-slip, not on the run: the run's `paid` state is derived (every slip of the month paid), never a stored transition. Canonical table `payroll_runs`.
_Avoid_: Month (ambiguous), Pay cycle, Batch

**Payroll Run Roster**:
The Employees expected to be paid for a particular month, based on their employment dates and pay agreements. Finalization validates and saves this set. Later employee changes do not rewrite it; late-discovered work remains a separate review item.
_Avoid_: Payroll Roster (the workforce-report population), Existing slips, Current active employees

**Component Rate** (was "Payroll Schedule"):
The versioned rate for a statutory or allowance component (DA, PT, MLWF, bonus, incentive, insurance) with `component_type`, `value`/`value_type`, and `effective_from`/`effective_to`. Canonical table is `payroll_schedules` — the single source for ALL component rates, incl. DA (legacy `da_schedule` retired). Served under `/admin/payroll/rates`.
_Avoid_: Payroll Schedule (collides with pay-period cadence), Config, Slab

**DA** (Dearness Allowance):
The inflation-linked component of Basic+DA, read from `payroll_schedules` (component*type `da`) everywhere.
\_Avoid*: Allowance without qualifier

**Gross**:
The month's earnings before deductions. On a historical (pre-#503) Payroll Slip
it is Hourly Rate × Logged Hours, from which
basic+da+hra+conveyance+call*allowance+other_allowances+bonus+incentive are
derived. On a new explicit-Pay-Basis slip it is the sum of its priced components:
prorated Monthly earnings (monthly basis) or Hourly wage × regular Payable Hours
(hourly basis), plus Daily Overtime and other priced allowances, with any signed
Payroll Adjustment included once. Never the Salary Profile's agreed
`gross_salary`, and never CTC itself.
\_Avoid*: CTC, Basic, Salary (ambiguous)

**CTC**:
Cost to company — the agreement's explicit monthly
`employee_salary_profile.employer_cost`. A present zero is a real agreed CTC,
not a request to fall back. Only when canonical CTC is absent do readers use the
established positive-only `gross_salary`, then `gross` fallback and disclose
that legacy basis; an invalid canonical value is never replaced by a legacy
amount. On historical Payroll Slips priced under ADR-0010 it was apportioned
over the month's Basis Hours to give the Hourly Rate. It never supplies a
missing Monthly earnings amount or Hourly wage on a new
explicit-Pay-Basis slip, and no reader re-prices a recorded slip from it.
Employer contributions on new slips are calculated from recorded statutory
eligibility and recorded on the slip; they never reduce net pay (ADR-0040, #511).
_Avoid_: Gross, Package

**Basis Hours**:
The payroll month's payable hours — working days (Sundays and active
`holiday_master` dates excluded) × the agreement's standard daily hours. New
agreements require a positive `std_hours_per_day`; an older agreement without
one keeps the calculation's 8-hour default. The divisor that turned a month's
CTC into its Hourly Rate on historical ADR-0010 slips. It is not the Payable
Days denominator for new monthly slips, which uses the full month's working
days on the Timesheet Report calendar (see Payable Days).
_Avoid_: Standard hours, Capacity (that is net of leave)

**Hourly Rate**:
Legacy rate on historical ADR-0010 slips: CTC ÷ Basis Hours. Gross there is
Hourly Rate × Logged Hours; the slip stores the two-decimal rate it printed
while the money math uses the unrounded value. New explicit-Pay-Basis slips do
not use it (see Hourly wage).
_Avoid_: Rate (unqualified)

**Leave Application**:
An employee's request for time off with a start date, end date, type, reason, and status (`pending`, `approved`, or `rejected`). One employee can never hold two intersecting `pending`/`approved` applications — the server rejects that as its own overlap.
_Avoid_: Leave (ambiguous), Overlapping leaves (when meaning one person's own collision)

**Leave Year**:
The financial year that leave belongs to, 1 April to 31 March, named by its first calendar year (2026 = April 2026 to March 2027). Stored in `employee_leaves.year`.
_Avoid_: Calendar year (for leave balances)

**Paid Leave**:
The standard yearly leave allowance (code `PL`), 21 days by default. Someone who joins during the Leave Year gets a share for the months from joining to March, rounded to the nearest half day. An administrator can change the default or one Employee's total.
_Avoid_: Privilege Leave

**Earned Leave**:
Extra paid days (code `EL`) that an administrator gives to one Employee for a Leave Year. There is no default.

**Leave Overlap**:
Two or more _different_ employees whose `pending` or `approved` applications intersect on at least one calendar date. `rejected` applications never count toward an overlap.
_Avoid_: Concurrent Leave

**Capacity**:
Net available working hours for an Employee in a period — 8h per working day (excluding Sundays, 2nd/4th Saturdays, and active non-optional `holiday_master` dates — an optional holiday is a working day), minus approved leave (8h per full day, 4h per half-day).
_Avoid_: Expected hours, Standard hours (ambiguous), Bandwidth

**Work Period**:
One continuous interval an Employee or External Team Member works against a Project Activity assignment, stored as one canonical `work_periods` row with authoritative IST Start and End instants. Duration is derived, not entered. A Work Period can cross midnight or a week boundary, stays one editable record, and contributes only each date's or week's elapsed share to Logged Hours. It is not an estimate, an Attendance Record, a Work Session, or approval of Payable Hours (ADR-0038).
_Avoid_: Work Session, Shift, Daily Activity Entry, Attendance Record

**Daily Activity Entry** (historical):
A duration-only per-day record in `user_activity_assignments.daily_entries`, with a date, hours, and optional quantity and remarks. It has no Start or End. Historical entries remain on their recorded dates; Accent does not invent endpoints or convert them into Work Periods.
_Avoid_: Work Period, Estimate, Derived daily slice

**Effective Daily Entries**:
The shared read-only daily attribution used by Logged Hours consumers: historical Daily Activity Entries plus Work Period elapsed slices split at IST midnight. Quantity is credited once on Date Completed. The Work Period projection is transactionally maintained and is not a second independently editable log.
_Avoid_: Canonical Work Period, Raw legacy history (when entries are merged)

**Logged Hours**:
The uncapped sum of hours in Effective Daily Entries for an Employee or External Team Member and period, including overtime. It is actual Project effort used by Timesheet and Project-effort readers; for Employees it also feeds utilization, billing and Project-cost readers, and, on historical ADR-0010 slips, the payroll numerator (Gross = Hourly Rate × Logged Hours). External Team Member Logged Hours never count toward utilization, billing, Project cost, attendance, or payroll. New hourly slips price reviewed Payable Hours, not raw Logged Hours.
It is never planned or estimated effort, Attendance Record hours, or Payable Hours approval; correcting a Work Period does not reprice a recorded Payroll Slip.
_Avoid_: Manhours (ambiguous), Planned hours, Assigned hours, Payable Hours

**Utilization**:
`total_logged / capacity × 100` per employee per month. Under <80%, healthy 80–100%, over >100%. Answers whether an Employee is underworked or overworked.
_Avoid_: Attendance %, Allocation %, Productivity

**Monthly Cost**:
CTC-based monthly price of an Employee, resolved from the one Salary Profile
agreement covering the payroll anchor — present `employer_cost` (including
zero), else the positive legacy `gross_salary` then `gross` fallback with its
source disclosed. A future-only agreement never fills a historical gap, so a
missing cover reads unavailable (never zero) and two or more covering
agreements read ambiguous; there is no latest-salary fallback. In the Employee
Utilization report a month the employment window only partly covers is
pro-rated by employed working days ÷ the month's working days, 2dp — a
full-month window reproduces the full CTC, and the row is marked partial
("Partial (window)") with the covered dates.
_Avoid_: Gross, Salary (ambiguous), Hourly rate

**Company Incurred Cost**:
Operating cost recognized for the company in a period, whether paid or unpaid. Includes direct Project costs, Company Overhead, and Unallocated Cost, each counted once.
_Avoid_: Cash paid, Sum of Project totals, PO value

**Company Overhead**:
Shared operating cost deliberately classified as not directly attributable to one Project. Distinct from a cost whose Project is unknown.
_Avoid_: Unallocated Cost, Bench Cost, Missing project

**Unallocated Cost**:
Recognized cost awaiting reliable classification as a direct Project cost or Company Overhead. Includes Unallocated Employee Cost and non-employee cost awaiting classification.
_Avoid_: Company Overhead, Bench Cost, Zero cost

**Cost Accrual**:
Estimated cost for goods or services already received but not yet invoiced. The related invoice replaces the estimate rather than creating a second cost.
_Avoid_: Supplier commitment, Advance, Forecast cost

**Cost Identity**:
The stable `cost_uid` of one underlying cost, minted when the cost is captured and carried by every later source reference, command, and revision. One underlying cost has one identity whichever workflow recorded it; the expense number stays a display and search reference.
_Avoid_: Expense number (when meaning identity), Row id, Document number

**Non-operating Item**:
A recorded spend whose nature is an advance, deposit, prepayment, or capital item (`expenses.cost_nature`), rather than operating cost. Its payment or invoice is a balance, not Company Incurred Cost; it is shown separately with its identity, amount, currency/tax basis, evidence, and unconsumed amount. A treatment that is still undecided stays explicitly unresolved and is also excluded from operating cost.
_Avoid_: Operating cost, Fixed asset register, Capitalization decision

**Period Charge**:
An approved, evidenced consumption, depreciation, or amortization of a Non-operating Item's supported balance, dated in its own month (`expense_period_charges`). Only an approved charge becomes Company Incurred Cost, in that month, with the item's destination and currency. One item month and basis holds one approved charge, and the approved charges never exceed the item's confirmed balance; cancelling a charge is reasoned, versioned, and restores the balance.
_Avoid_: Depreciation schedule, Automatic amortization, Payment

**Recognition Period**:
The month a cost belongs to (`recognition_period`, as its first day), with `period_basis` saying how it was established. It comes from the received-work/service period, or from the bill date as a disclosed fallback; an order date or a payment date never sets it.
_Avoid_: Invoice month, Payment month, Accounting period

**Recognition State**:
A direct cost's financial state — `draft`, `pending_evidence`, `recognized`, `rejected`, or `cancelled`. Only `recognized` is confirmed cost, and only an authorized recognize command sets it. It is not the expense register's `status`, so approving a register row does not create cost.
_Avoid_: Expense status, Approval status, Paid

**Supplier Cost**:
The recognized cost of one supplier invoice — the single liability for the goods or services received. A payable follow-up, a receipt copy, or a later payment references this one cost; none of them creates another. Its gross liability, transaction currency, tax treatment, and evidence stay on the invoice, and its Recognition Period comes from the service period (the invoice date only as a disclosed fallback).
_Avoid_: Payable amount, Payment, Receipt copy

**Service-Period Slice**:
One received-work period's share of a supplier invoice that covers several periods (`supplier_invoice_periods`). The slices total the invoice gross exactly, each month counts only its own slice, and recognition is refused while they do not total it. A slice is never a second cost.
_Avoid_: Partial invoice, Split payment, Duplicate invoice

**Financial Cost Link**:
A durable, reviewed mapping from a foreign row (payable, receipt copy, settlement, funding event) to a cost's `cost_uid`, held in `financial_cost_links` with a role, a basis, and a review state. Only confirmed links are authoritative; a text candidate stays pending review and never merges identity or totals.
_Avoid_: Duplicate expense, Auto-match, Journal entry

**Incurred Project Cost**:
Employee cost and non-employee expenses recognized for a Project in a period, whether paid or unpaid. Excludes unfulfilled supplier commitments and client order value.
_Avoid_: Cash paid, PO value, Total committed exposure

**Comparable Period**:
The prior period a month is measured against. A month that has fully elapsed is compared with the whole prior month — so June against May includes 31 May even though June has 30 days. An unfinished month is compared over equivalent elapsed service periods: the first N days of both months, where N is the day the month is measured to (`as_of`, today by default) and the prior window is clamped to the prior month's length — a clamped window is disclosed as unequal. A cost is inside the window only when its received-work period is fully dated and wholly inside it — start and end in the window's own month, with the end on or before the window's last day; a period crossing the cutoff, a period starting in the prior month, and a bill-date-only period are unproven: never prorated, never counted by their first day, and the change they would distort is withheld (`unproven`, disclosed as `window_evidence_unproven`). Approved period charges and recorded employee cost are day-less monthly cost the window cannot place either, so they are disclosed as `dayless_monthly_cost_unproven` and withhold the change. Late entries (entered after the window closed), backdated recognition, and unequal coverage between the two windows are disclosed with the comparison, and a Project with no prior-period record has an unknown prior amount, never a zero.
_Avoid_: Prior month (when the window may be partial), Budget, Full prior period

**Cost to Date**:
Cumulative confirmed cost of every month before the reported one plus the reported window, so it is stated through the window's last day rather than the month's. A contributing unknown amount makes it unknown (`null`), not zero.
_Avoid_: Lifetime cost, Total commitment, Budget consumed

**Project Cost Ranking**:
The report's two orderings of the same Project rows inside one currency: largest available monthly cost, including salary estimates, and largest confirmed change against the Comparable Period. A row whose comparison amount is unknown is not placed by increase — it is reported as unranked with its reason. Ties share a position.
_Avoid_: Sort order, Priority, Importance

**Outstanding Supplier Commitment**:
The portion of a supplier order not yet recognized as incurred cost. Paying a supplier invoice does not itself create another incurred cost.
_Avoid_: Unpaid invoice balance, Client PO balance, Cash paid

**Outward Cash Paid**:
Dated supported third-party money out in a month (`cash` on the reconciliation): recorded settlements, native payroll payouts, and dated petty-cash spending, each counted once by canonical movement identity (`settle:<uid>`, `payroll:<slipId>`, `petty:<rowId>`). Bank-into-float funding is one internal movement per voucher (`fund:<voucherId>`) shown outside paid. Client receipts, internal transfers, undated balances, and unlinked free-text rows are disclosed as legacy evidence, never counted.
_Avoid_: Company Incurred Cost, Funding, Client receipts, Current balance

**Outward Settlement**:
One dated outward movement against a canonical cost or payroll slip identity (`financial_settlements`, idempotent `settle-<uuid>`), with amount, currency, cash date, reference, destination, actor, and version. Withholdings and deductions remit against the same liability without reducing its cost. A manual settlement never restates a native movement (payroll payout, petty spend, funding). Corrections are versioned commands with history, never edits or deletes.
_Avoid_: Second expense, Payroll payout (when meaning the native one), Funding

**Petty Cash Funding**:
Cash moved into the petty-cash float — one cash voucher (`cash_vouchers`) and its mirrored credit row in `petty_cash_expenses` are one funding event. Cash movement only: neither the voucher total nor the mirrored credit is operating cost. The pair carries a funding-event identity (`fund-<voucher>`, never a Cost Identity), and repeat mirroring updates that one row.
_Avoid_: Petty cash expense, Petty cash cost, Advance

**Petty Cash Spend**:
Actual petty-cash spending — one debit row in `petty_cash_expenses` with its own Cost Identity, Recognition Period, approval state, and Project / Company Overhead / Unallocated classification. Spending creates cost once; a receipt already linked to another cost (`linked_cost_uid`) settles that cost instead of creating a second one, and missing voucher or Project linkage stays disclosed rather than inferred from free text.
_Avoid_: Petty cash funding (the voucher side), Cash balance, Payment

**Remaining Supported Funding**:
Petty-cash funding dated in a period minus the spending drawn from vouchers in that period. Spending with no voucher linkage is cost but reduces no funding; unspent funding is never operating cost.
_Avoid_: Petty cash balance, Cash in hand, Unspent expense
**Order**:
A client or supplier commitment with one **explicit** direction — `client` or `supplier` — stored in `orders`, identified by `order_uid`, and carrying its counterparty, Project, currency, tax/amount basis, order date, source document, status, and firm/cancellable evidence. The order number is a display and search attribute, never the identity: the same number may name two different orders.
_Avoid_: Purchase order (when direction is unknown), PO, Commitment

**Client Order**:
An Order with direction `client` — commercial context for a Project. Its value is never incurred cost, supplier commitment, or recognized revenue; a client invoice may reference one, and its invoiced value rolls up on the order.
_Avoid_: Sales order (when meaning an Order), Client PO value, Revenue

**Supplier Order**:
An Order with direction `supplier`. Its value is an Outstanding Supplier Commitment, not incurred cost; recognized goods or services consume it.
_Avoid_: Purchase order (when direction is unknown), Supplier cost, Expense

**Order Identity**:
The stable `order_uid` minted when one underlying order is captured; every later reference — invoices, documents, consumption — carries it. The document number stays a display and search attribute.
_Avoid_: PO number (when meaning identity), Row id, Document number

**Legacy Order Copy**:
An order representation left in a pre-canonical store (`purchase_orders`, `outgoing_purchase_orders`, `project_purchase_orders`, or a `project_invoices` row with `tab_type = 'purchase_order'`). It carries no reliable direction, so it is queued in `order_legacy_mappings` until a document-backed, versioned review classifies, links, or marks it a duplicate representation. Table names, counterparty text, and client-invoice links are not direction evidence, and a shared document number is not proof of one order.
_Avoid_: Duplicate order (when unresolved), Old PO, Archived order

**Project Employee Cost**:
The share of an Employee's recorded monthly payroll employer cost, including earnings and employer contributions, attributed to a Project by its share of the Employee's Logged Hours. Excludes project expenses and supplier costs; it is not a measure of cash paid.
_Avoid_: Total project expenditure, Total project cost, Project payments

**Unallocated Employee Cost**:
Recorded payroll employer cost that cannot be attributed to a Project. Includes the share for Logged Hours without a Project and the full cost of an Employee with no Logged Hours; it is not Bench Cost.
_Avoid_: Bench Cost, Zero project cost, Missing salary

**Project Cost Allocation Revision**:
An explicit correction to how finalized employee payroll cost is attributed to Projects. Preserves the previous attribution and the reason for the correction; it does not itself change the employee's payroll cost.
_Avoid_: Payroll correction, Timesheet edit, Payroll regeneration

**Project Cost Allocation Reconstruction**:
A one-time rebuild of a finalized Payroll Slip's Project attribution from its recorded employer cost and the available monthly Logged Hours, for slips that predate saved allocations. Stored as a proposal until a reviewer approves it; the result is labelled reconstructed and never presented as the original finalization-time attribution.
_Avoid_: Payroll repricing, Salary Profile estimate, Original allocation

**Bench Cost**:
`monthly_cost − Hourly Rate × logged_hours` — Monthly Cost (pro-rated for a partial window, see above) minus the utilized figure, priced with the same CTC ÷ Basis Hours rate a Payroll Slip pays with (ADR-0010), so the report reconciles with the slips. The utilized figure plus Bench Cost foots to Monthly Cost per row and in totals (overload may read negative); a row without a covering Salary Profile shows blank cost, never zero.
_Avoid_: Fractional cost, Loss, Waste

**Weekly Off**:
A scheduled non-working day — every Sunday plus the 2nd and 4th Saturdays of the month. Stored as attendance status `WO`.
_Avoid_: Weekend, Holiday, Sunday-off

**Sandwich**:
A Weekly Off or Holiday run bracketed by leave on both sides inside one continuous absence — each bracketed day is deducted as leave. Canonical: Sat leave + Sun WO + Mon leave → Sun deducted.
_Avoid_: Sandwich holiday, Bridge leave

**Punch**:
A single biometric check-in/out event captured by a Smart Office device, stored in `attendance_logs` under the device's employee code and attributed to an Employee at ingest (see Device Code). Direction may be inferred when the device doesn't report one.
_Avoid_: Attendance log (ambiguous), Log entry, Scan

**Device Code**:
The code a Punch arrives under (`attendance_logs.employee_code`) and the code an Employee is enrolled under (`employees.smartoffice_code`) — the same namespace, matched at ingest, which stamps the Punch's employee (`attendance_logs.employee_id`). Attribution is fixed when the Punch is stored: re-enrolment changes future matches only, and every reader counts a Punch by its stamped employee, never by the code written on it.
_Avoid_: Employee Code (unqualified — `employees.employee_id` also carries that name), Smart Office code (names the column, not the concept)

**Time Present**:
The measured office-presence duration for one Employee on one day — the day's last Punch minus its first, ignoring the Punches in between. Direction-agnostic (real devices report no direction, so direction is not evidence) and pooled across devices, so one accidental middle Punch can neither shorten nor lengthen the day. A shift crossing midnight counts on the day it began: a next-day Punch joins the day only when it is chronologically after that day's last Punch and within 12 hours of the day's first, and a merged Punch is consumed, so no Punch is ever counted for two days. A day with a single Punch is uncomputable and shows an em dash, never 0 — zero would read as "was there and left instantly". A would-be merge past 12 hours is refused rather than believed, leaving the day uncomputable instead of inventing an implausible presence. It is explicitly **not** Logged Hours (the billed effort and the payroll numerator, ADR-0010), **not** Capacity, **not** Payable Day and **not** Payable OT — each is a different quantity, and reading Time Present as Logged Hours would silently re-price payroll. Deliberately uncapped on a half day: a day authored as `HD` measures its true span here while the attendance grid credits 4 hours, because a half day is HR intent, not a measurement (ADR-0007, ADR-0015).
_Avoid_: Logged Hours (the two are not interchangeable — one bills, one measures), Attendance %, Presence hours, Span, Hours present

**First Punch / Last Punch**:
The earliest Punch of one Employee's day and the latest Punch of that same day. Both are direction-agnostic (real devices report no direction) and pooled across devices, like Time Present. They are a measurement of attendance, never a claim about it. A lone Punch yields a First Punch and no Last Punch. The Attendance Report labels this pair "In" and "Out". The employee attendance grid uses the same words for a different pair (ADR-0015, ADR-0029).
_Avoid_: In/out times (the Attendance Record's authored times, not these: same words, different evidence), arrival and departure, check-in and check-out

**Attendance Record**:
The human-authored daily attendance cell for one Employee — status (`P`/`HD`/leave codes/`WO`/`H`), in/out times, and OT — stored in `employee_attendance`. Status is authoritative over Punch evidence; times on a punch day follow the device (ADR-0007).
_Avoid_: Attendance (ambiguous), Attendance log (when meaning the cell), Punch (when meaning the day)

**Payable Day**:
Attendance credit toward salary — `P` = 1, `HD` = 0.5, paid leave (`PL`/`CL`/`SL`/`EL`) = 1; `WO`/`H`/`A`/`LWP`/`UL` = 0.
_Avoid_: Present day, Working day

**Payable OT** (historical term):
The former attendance-grid payability gate — daily excess over 8h counted only when it exceeded 2h (ADR-0006). The 2026-12-17 client salary-sheet amendment removes that gate from both attendance and payroll: every recorded overtime hour past 8h/day is now payable. Historical records keep their meaning.
_Avoid_: Daily Overtime (payroll pricing), OT (ambiguous)

**Session**:
One browser's authenticated login of one User — established by logging in, ended by logging out, a password change/reset, or deactivation. Ending a Session does not end the User's other Sessions, and a Session is the unit revocation acts on.
_Avoid_: Login (the act, not the state), Token (the credential, not the identity), Cookie (the carrier)

**Public endpoint**:
An API endpoint that deliberately answers without a Session — exactly: login, logout, the session probe, the attendance webhook (authenticated by its own Bearer secret), and the minimal health probe. Everything else requires a Session and a permission check.
_Avoid_: Unauthenticated route, Anonymous API, Open endpoint

**Financial Close**:
A reviewed company financial month saved with immutable closed figures (`financial_close_snapshots`, `close-<uuid>`). The close freezes the month's Company Incurred Cost, source and Project identities, allocation and financial versions, classification, currency and tax basis, and evidence states exactly as the report stated them. Unresolved cost exceptions, unwired sources, unsupported commitments, and an empty month block the close; pending payroll, partial cash cover, and legacy cash gaps are disclosed warnings. Once closed, ordinary writes to the month are refused (`409 month_closed`); only explicit revisions can change closed figures. Payroll finalization freezes attribution but never closes the month.
_Avoid_: Payroll finalization, Locked run, Frozen estimate

**Financial Revision**:
An authorized correction to a closed financial month (`financial_revision_events`, `rev-<uuid>` or a caller-supplied key) carrying the target cost or settlement, the operation (correct or reverse), the version read, the frozen closed version targeted, a reason, an evidence reference, the actor, and the timestamp, with the prior and new figures preserved. A revision runs through the source's own command path, carries linked order consumptions forward in the same transaction, and never rewrites the frozen close. Payroll attribution keeps its allocation revision contract instead.
_Avoid_: Edit, Reversal without reason, Rewriting history

**Version-Matched Expenditure Evidence Export**:
An authorized multi-sheet Excel workbook export (`GET /api/reports/company-monthly-cost/download?view=expenditure`) containing version-matched audit evidence for company and project expenditure reconciliation. It delivers five sheets: Company Reconciliation, Project Detail, Budgets & Commitments, Cash Paid, and Revisions & Close. The export matches the web report calculations, distinguishes missing data from zero, keeps company reconciliation totals intact when filtered by project, and displays commercial client orders with an explicit non-revenue non-profit disclaimer.
_Avoid_: Unverified export, Filtered company total, Ad-hoc spreadsheet

**CRM Presence**:
A User's recently reported activity and availability within Accent. It does not establish attendance, Logged Hours, or productivity.
_Avoid_: Employee presence, Productivity, Time Present

**Dashboard Log In**:
One User's first recorded entry into Accent for the day, including entry with an already-signed-in Session.
It stays fixed across later logins, refreshes, and tabs.
_Avoid_: First Punch, Sign-in time, Session start

**Dashboard Log Out**:
One User's latest recorded app contact for the day, which advances while Accent stays open.
It is last access only, not proof of explicit sign-out, departure, attendance credit, or hours worked.
_Avoid_: Sign-out, Last Punch, Session end

**Work Session**:
A User's system-observed presence span on one day — opened by the day's first
activity event and ended by an explicit logout, by the page-close beacon when the tab
or window goes away, or by the staleness sweep that stamps the last activity signal.
An activity signal is active evidence — a page view, a logged action, or a heartbeat
reporting not-idle — never an idle heartbeat or a logout.
It is not a Session (the authenticated login itself, which revocation acts on) and not
Time Present (the device-measured span), and a User can hold more than one on a day.
_Avoid_: Session (the login, not the span), Punch (a device event), Shift

**Timesheet**:
An Employee's or External Team Member's month view of worked hours. It uses
Project Logged Hours from Effective Daily Entries — historical Daily Activity
Entries plus Work Period slices — and falls back to Attendance Record status
hours (`P` = 8h, `HD` = 4h) when no Project hours are logged. An External Team
Member's Timesheet has no Attendance Record fallback, is pulled from the admin
Timesheet Report only, and derives its worked days from days with Logged Hours,
with no absent or leave counts. Worked-hours overtime counts every minute past
8 (ADR-0006), independently of Payable OT. A Timesheet carries no Punch times;
Punches feed Time Present and the Attendance Record's times instead.
_Avoid_: Attendance Record (the daily cell), Logged Hours (the Project effort it
includes), Payable OT (the paid variant)

**Project Team Member**:
A person explicitly included in a Project's team: an Employee or an External Team Member. Internal team membership grants project workspace access; an External Team Member's membership grants activity participation only. Assignment to a Project Activity alone does not establish team membership.
_Avoid_: Activity assignee, Project Lead (when meaning every team member)

**External Team Member**:
A person represented by a vendor-linked User Account who is explicitly included in a Project's team and is not an Employee. An External Team Member can be assigned Project Activities and record Work Periods on Projects where they are on the current team, and can be Team Member but never Project Lead. Team membership gives activity participation only, not project workspace access. Their Logged Hours count as Project effort for project views and Timesheet, but never toward utilization, billing, Project cost, attendance, or payroll. They never appear in the Employee Master.
_Avoid_: Deputation employee, Vendor Employee, Contract employee (when meaning an External Team Member)

**Project Lead**:
A Project Team Member designated to lead a particular Project. This responsibility belongs to that Project and does not grant authority over other Projects.
_Avoid_: Lead (the project enquiry), System role, Project administrator

**Project Document**:
A document belonging to a Project, held in one of three stores: an uploaded file, a
planning-library document chosen from a master list, or a received/issued document
recorded as a text list. A Project's document count spans all three stores, while a
Project name that opens documents opens that Project's uploaded files.
_Avoid_: Attachment, Project file, Scan

**Legacy Review**:
A decision a permitted reviewer makes about a stored Lead value the cutover could not resolve from evidence: the stage label, the owner display name, or the canonical Proposal of an enquiry with several linked Proposals. The original value, the selected resolution, the reason, the reviewer, and the time are kept together (ADR-0031).
_Avoid_: Data cleanup, Automatic mapping, Lead edit

**Canonical Proposal**:
The one Proposal that is authoritative for a Lead. Exactly one linked Proposal is evidence-backed; several linked Proposals stay linked and need a reviewer's choice. A canonical Proposal is never chosen by date or title, and choosing one never deletes the others.
_Avoid_: Latest proposal, Preferred proposal, Duplicate cleanup

**Discipline Cost Rate**:
A finance-approved internal cost per estimated delivery hour for one discipline. It is a pricing assumption, not an Employee's payroll Hourly Rate or a client billing rate.
_Avoid_: Salary rate, Billing rate, Hourly Rate

**Proposal Overhead Allowance**:
The share of Company Overhead included in a Proposal Cost Estimate, calculated as a percentage of estimated labour cost. It is not direct delivery cost or an uncertainty allowance.
_Avoid_: Contingency, Direct expense, Profit margin

**Proposal Contingency**:
A reviewed amount reserved for uncertainty in delivering a Proposal, supported by an explanation. A zero amount requires explicit review and is distinct from Company Overhead and required margin.
_Avoid_: Overhead, Profit, Unspecified buffer

**Proposal Pricing Margin**:
The share of a Proposal's price remaining after its Proposal Cost Estimate and reviewed Proposal Contingency. The price excludes output GST; this estimated margin is not markup or realized profit.
_Avoid_: Markup, Actual profit, Profitability estimate (unqualified)

**Minimum Proposal Price**:
The price required to meet the finance-approved Proposal Pricing Margin using the reviewed cost and contingency assumptions. A lower price requires Pricing Exception Approval rather than changing the calculated minimum.
_Avoid_: Guaranteed profit, Non-negotiable price, Walk-away price

**Proposal Cost Estimate**:
The estimated cost of delivering a fixed-price Proposal, including employee effort, direct expenses, supplier work, and an explicit allowance for Company Overhead. It is a pricing assumption, not Incurred Project Cost or cash paid.
_Avoid_: Actual cost, Payroll cost, Cost to Company

**Proposal Effort Estimate**:
The estimated hours required to deliver a Proposal, stated by discipline and reviewed by delivery staff. It does not require named Employees and is distinct from Logged Hours.
_Avoid_: Logged Hours, Attendance, Staffing commitment

**Pricing Exception Approval**:
An authorized person's reasoned approval to issue a Proposal below its required pricing threshold, bound to one exact Proposal Pricing Revision. The approver must be neither the Proposal creator nor an author of that revision.
_Avoid_: Self-approval, Proposal acceptance, Client approval

**Proposal Pricing Revision**:
One version of a Proposal's scope, estimated effort, cost assumptions, price, currency, and validity. Its reviews and approvals apply only to that version, not to later pricing-relevant changes.
_Avoid_: Current proposal (unqualified), Approval carried forward, Historical actuals

**Quotation**:
The client-facing document attached to a Proposal that sets out scope, deliverables, fees, and payment terms.
_Avoid_: Proposal Pricing Revision, Proposal Cost Estimate

**Quotation Draft**:
The editable working copy of a Proposal's Quotation. Saving a draft does not create a numbered revision.
_Avoid_: Quotation Revision, Issued Quotation

**Quotation Revision**:
A numbered, read-only version of a Quotation. It remains available to reprint after another revision is saved.
_Avoid_: Draft, Proposal Pricing Revision

**Stored-Value Inventory**:
The record of what legacy Leads actually stored before mapping: every distinct stage label and owner name, how many Leads carry it, and whether it was auto-resolved, ambiguous, or unresolved. It exists so no value is classified without evidence (ADR-0031).
_Avoid_: Migration log, Import report

**Ticket Handler**:
A member of a Ticket Department's designated role who shares responsibility for its support requests. This responsibility does not grant system administration rights.
_Avoid_: Super-admin, System administrator, Sole assignee

**Ticket Department**:
A support team, such as IT, HR, or Admin, that receives employee support requests. It has one designated role whose members handle its tickets.
_Avoid_: Employee department, System role, Individual assignee
