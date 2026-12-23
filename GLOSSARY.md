# Accent

Accent is a CRM and HR platform for leads, projects, and monthly payroll for payroll and contract staff.

## Language

### Leads

**Lead**:
One potential project enquiry from a person or company. Separate project needs are separate Leads, even when they share a company or contact.
_Avoid_: Company, Contact, Customer

**Lead Stage**:
A Lead's qualification progress: New, Attempting Contact, Connected, Qualified, Nurture, Disqualified, or Converted. Proposal negotiations and sale outcomes are not Lead Stages.
_Avoid_: Call outcome, Proposal stage

**Qualified Lead**:
A Lead with a named contact, a usable phone number or email address, and a clear project need. Confirmed budget and timing are not required for Lead Conversion.
_Avoid_: Won lead, Converted lead

**Nurture Lead**:
A Lead that is not ready to proceed now but remains suitable for a future follow-up.
_Avoid_: Lost lead, Disqualified lead

**Disqualified Lead**:
A Lead that is not suitable to proceed, with a recorded reason. One unanswered or failed call does not establish disqualification.
_Avoid_: Failed call, Lost proposal

**Lead Conversion**:
The handoff of a Lead into a linked Proposal when that Proposal is created. Conversion does not mean the Proposal is accepted or a Project starts.
_Avoid_: Sale won, Proposal acceptance, Project start

**Lead Owner**:
The one person accountable for a Lead and its next follow-up. Other permitted people can record activities; a Lead without an owner belongs to the intake queue.
_Avoid_: Sole editor, Activity author

**Lead Activity**:
One recorded piece of work on a Lead: a call, an email, a meeting, or a note. An activity keeps the time it happened, the time it was recorded, and the person who recorded it. A scheduled next action is work, not an activity, until it happens.
_Avoid_: Follow-up, Task, Timeline entry

**Lead Outreach**:
A completed call, email, or meeting for a Lead. A note or scheduled next action is not outreach, and outreach does not necessarily establish contact.
_Avoid_: Successful contact, All recorded work

**Call Outcome**:
What happened during a call: Connected, No Answer, Busy, Voicemail, or Wrong Number. It is not the status of the work and not the Lead Stage.
_Avoid_: Task status, Lead Stage, Call note

**Lead Next Action**:
The dated next step of a Lead. Attempting Contact, Connected, Qualified, and Nurture need one; New, Disqualified, and Converted do not.
_Avoid_: Follow-up date column, Reminder, Proposal revision

**Lead Correction**:
A recorded repair of a Lead activity. It keeps the previous values, the reason, the person who corrected it, and the time. A corrected activity stays one activity.
_Avoid_: Edit, Deletion, Overwrite

**Enquiry Date**:
The stated date of a Lead's enquiry, which can be unknown or corrected. It is distinct from the date the Lead was recorded.
_Avoid_: Record creation date, Verified receipt date

**Lead Intake**:
The recording of new Leads in Accent during a period. It measures system entry, not when the enquiries actually arrived.
_Avoid_: Leads received, Actual arrivals

**Lead Intake Cohort**:
The group of Leads first recorded during the same reporting period. Their later progress belongs to that group, even when it happens outside the intake period.
_Avoid_: Leads worked in period, Enquiries dated in period

**Lead Cohort Conversion Rate**:
The share of a Lead Intake Cohort with an evidenced Proposal handoff by the stated observation time. It is not the number of handoffs in a period divided by that period's new Leads.
_Avoid_: Sales win rate, Period conversion ratio

**Legacy Review**:
A decision a permitted reviewer makes about a stored Lead value the cutover could not resolve from evidence: the stage label, the owner display name, or the canonical Proposal of an enquiry with several linked Proposals. The original value, the selected resolution, the reason, the reviewer, and the time are kept together (ADR-0031).
_Avoid_: Data cleanup, Automatic mapping, Lead edit

**Stored-Value Inventory**:
The record of what legacy Leads actually stored before mapping: every distinct stage label and owner name, how many Leads carry it, and whether it was auto-resolved, ambiguous, or unresolved. It exists so no value is classified without evidence (ADR-0031).
_Avoid_: Migration log, Import report

### Proposals

**Canonical Proposal**:
The one Proposal that is authoritative for a Lead. Exactly one linked Proposal is evidence-backed; several linked Proposals stay linked and need a reviewer's choice. A canonical Proposal is never chosen by date or title, and choosing one never deletes the others.
_Avoid_: Latest proposal, Preferred proposal, Duplicate cleanup

**Proposal Effort Estimate**:
The estimated hours required to deliver a Proposal, stated by discipline and reviewed by delivery staff. It does not require named Employees and is distinct from Logged Hours.
_Avoid_: Logged Hours, Attendance, Staffing commitment

**Proposal Cost Estimate**:
The estimated cost of delivering a fixed-price Proposal, including employee effort, direct expenses, supplier work, and an explicit allowance for Company Overhead. It is a pricing assumption, not Incurred Project Cost or cash paid.
_Avoid_: Actual cost, Payroll cost, Cost to Company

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

### People and access

**Employee**:
A current or former employee of the company, represented by an employment record. An Employee may have a User Account, but does not need one.
_Avoid_: User, Staff, Resource

**User Account**:
The identity a person uses to access and work in Accent. Disabling a User Account does not end employment or change ownership of recorded work.
_Avoid_: Employee, Login (when meaning the identity)

**Employee Type**:
How an **Employee** is filed in the company directory: Payroll, Contract, Deputation, Permanent, Intern, or not set. It decides who appears in workforce reports, never how someone is paid; that is their **Salary Type** (ADR-0015).
_Avoid_: Employment status, Worker type, Salary Type

**Employment Term**:
Whether employment is ongoing or limited to an agreed period. A fixed term does not determine the Pay Basis.
_Avoid_: Salary Type, Pay Basis

**Payroll Roster**:
The Employees a workforce report covers: live records whose **Employee Type** is Payroll. Employee Utilization scopes it to those employed during the viewed month; the Attendance report uses today's active Employees (ADR-0003, ADR-0015). A missing **Salary Profile** does not remove anyone.
_Avoid_: Active employees, Payroll staff (when meaning this roster), Headcount

**Session**:
One browser's authenticated login by one User. It ends at logout, password change, or deactivation, without necessarily ending that User's other Sessions.
_Avoid_: Login (the act, not the state), Token (the credential, not the identity), Cookie (the carrier)

**Public endpoint**:
An API endpoint that deliberately answers without a **Session**. The complete list is in ADR-0014.
_Avoid_: Unauthenticated route, Anonymous API, Open endpoint

**CRM Presence**:
A User's recently reported activity and availability within Accent. It does not establish attendance, Logged Hours, or productivity.
_Avoid_: Employee presence, Productivity, Time Present

**Work Session**:
One span of a User's observed activity in Accent on a day, ended by logout, page close, or inactivity. A User can have several in a day (ADR-0033).
_Avoid_: Session (the login, not the span), Punch (a device event), Shift

**Dashboard Log In**:
One User's first recorded entry into Accent for the day, including entry with an already-signed-in Session.
It stays fixed across later logins, refreshes, and tabs.
_Avoid_: First Punch, Sign-in time, Session start

**Dashboard Log Out**:
One User's latest recorded app contact for the day, which advances while Accent stays open.
It is last access only, not proof of explicit sign-out, departure, attendance credit, or hours worked.
_Avoid_: Sign-out, Last Punch, Session end

### Projects

**Project Team Member**:
A person explicitly included in a Project's team: an Employee or an External Team Member. Internal team membership grants project workspace access; an External Team Member's membership grants activity participation only. Assignment to a Project Activity alone does not establish team membership.
_Avoid_: Activity assignee, Project Lead (when meaning every team member)

**External Team Member**:
A vendor-linked person included in a Project's team who is not an **Employee**. They can take activities and record **Work Periods**, but cannot be **Project Lead** or open the Project workspace (ADR-0042).
_Avoid_: Deputation employee, Vendor Employee, Contract employee (when meaning an External Team Member)

**Project Lead**:
A Project Team Member designated to lead a particular Project. This responsibility belongs to that Project and does not grant authority over other Projects.
_Avoid_: Lead (the project enquiry), System role, Project administrator

**Project Document**:
A document belonging to a Project: an uploaded file, a planning-library document, or a received or issued document recorded as text. A Project's document count includes all three.
_Avoid_: Attachment, Project file, Scan

### Salary agreements

**Salary Profile**:
An **Employee**'s dated pay agreement and the input to payroll. It records **CTC**, **Salary Type**, **Pay Basis** terms, standard daily hours, and entitlements. A missing term stays missing rather than being inferred from another amount (ADR-0001, ADR-0036).
_Avoid_: Salary Structure, Compensation, Package, Gross

**Salary Type**:
The pay-agreement category on the **Salary Profile**: monthly, hourly, daily, contract, lumpsum, or custom. Contract selects the Contract pay stream; every other type selects the Payroll stream.
_Avoid_: Employee Type, Employment status, Pay type

**Pay Basis**:
The agreed method for earning pay: **Monthly earnings** or an **Hourly wage**. It is chosen independently of **Salary Type**, **Employee Type**, **Employment Term**, and **Client Deployment**. An agreement without one has missing pay terms, never inferred ones (ADR-0039).
_Avoid_: Salary Type, Employee Type, Contract (when meaning a pay formula)

**Monthly earnings**:
The agreed earnings for a full payable month on a monthly Pay Basis agreement. Recorded explicitly on the Salary Profile; never worked out from CTC.
_Avoid_: CTC, Gross, Salary (ambiguous)

**Hourly wage**:
The agreed wage for one payable hour on an hourly Pay Basis agreement. Recorded explicitly on the Salary Profile; never worked out from CTC÷hours or a client billing rate.
_Avoid_: Hourly rate (when meaning the stored legacy reference), CTC-derived rate

**CTC**:
Cost to company: the explicit monthly employer cost agreed in the **Salary Profile**. A recorded zero is a real amount. It prices cost reports and historical slips, never a missing **Pay Basis** term on a new slip (ADR-0010, ADR-0040).
_Avoid_: Gross, Package

**Salary Revision**:
A dated successor **Salary Profile** recording a genuine change of agreed terms. Earlier agreements and recorded **Payroll Slips** stay unchanged (ADR-0036).
_Avoid_: Salary overwrite, Salary Structure, Salary Correction

**Salary Correction**:
A fix to mistaken values in an unused **Salary Revision**, not a change to agreed pay. It is unavailable once payroll has used the agreement or its month (ADR-0036).
_Avoid_: Salary hike, New salary agreement, Salary Revision

**Salary Use Protection**:
Durable evidence that payroll has priced an **Employee**'s agreement for a month, so those terms cannot be silently changed. It survives deleting a draft slip or reopening a run (ADR-0036).
_Avoid_: Payroll Run lock, Audit log, Salary snapshot

**Salary Structure** (legacy):
The older pay agreement that **Salary Profile** replaced. It is a read-only fallback, used only when no Salary Profile covers the period (ADR-0001).
_Avoid_: Salary Profile (when meaning the legacy table)

### Payroll

**Payroll Run**:
The lifecycle record for one payroll month: draft, then finalized, which locks its **Payroll Slips**. Payment is recorded per slip, so a run is paid only when every slip is (ADR-0008).
_Avoid_: Month (ambiguous), Pay cycle, Batch

**Payroll Run Roster**:
The Employees expected to be paid for a particular month, based on their employment dates and pay agreements. Finalization validates and saves this set. Later employee changes do not rewrite it; late-discovered work remains a separate review item.
_Avoid_: Payroll Roster (the workforce-report population), Existing slips, Current active employees

**Payroll Slip**:
The recorded pay of one **Employee** for one month: earnings, deductions, net pay, employer cost, and the basis they were priced on. It is a snapshot; later agreement or rate changes never re-price it (ADR-0009). Historical slips price **Logged Hours** (ADR-0010); new slips price explicit **Pay Basis** terms (ADR-0040).
_Avoid_: Payslip, Salary Slip, Payroll Record

**Payroll Adjustment**:
A signed, reasoned correction to one paid **Payroll Slip**, priced once into the same **Employee**'s slip for a later month. The paid slip is never rewritten.
_Avoid_: Payroll Correction (when meaning the traced signed record), Arrears (unrecorded), Slip edit

**Gross**:
A month's earnings before deductions: every priced component, including **Daily Overtime** and any **Payroll Adjustment**. It is a result of pricing, not an agreed amount. Historical slips calculate it differently (ADR-0010).
_Avoid_: CTC, Basic, Salary (ambiguous)

**DA** (Dearness Allowance):
Dearness Allowance: the inflation-linked part of Basic + DA, set by its **Component Rate**.
_Avoid_: Allowance without qualifier

**Component Rate**:
The dated rate for a statutory or allowance component, such as **DA**, professional tax, or insurance.
_Avoid_: Payroll Schedule (collides with pay-period cadence), Config, Slab

**Paid Calendar Days**:
Calendar days in a month that earn **Monthly earnings**. Every employed day counts, including **Weekly Offs** and holidays, except unpaid leave, absence, and the unpaid half of a half day. The denominator is all days in the month. A working day without an **Attendance Record** makes the figure unknown (ADR-0040).
_Avoid_: Payable Days, Attendance Credit, Working days, Present days

**Payable Hours**:
Worked time that HR accepts for pricing: project **Logged Hours** plus any attendance fallback HR has confirmed. A day with missing time has unknown Payable Hours until HR records a **Confirmed Zero** (ADR-0040).
_Avoid_: Logged Hours (when meaning hours approved for pay), Billable hours, Submitted timesheet hours

**Daily Overtime**:
Every minute past the first eight hours of one **Timesheet** day. Days are never combined, and there is no minimum excess. Pricing differs by **Pay Basis** (ADR-0040).
_Avoid_: Payable OT (the retired gate), Overtime rate (as a stored pay term)

**Payroll Time Review**:
HR's per-day confirmation of uncertain time before pricing, by accepting attendance fallback or recording a **Confirmed Zero**. Changed inputs make a confirmation stale. Employees submit nothing (ADR-0040).
_Avoid_: Timesheet submission, Timesheet approval, Employee sign-off

**Confirmed Zero**:
HR's recorded decision that a day with missing time genuinely has no payable minutes. Absent data without that decision is missing time.
_Avoid_: Missing time, Zero hours (when unrecorded), Default zero

**Tax Period**:
The India financial year, 1 April to 31 March, that a payroll month belongs to. Income tax projections and prior earnings are scoped to it, never to the calendar year.
_Avoid_: Calendar year, Financial year (when meaning the company books), Payroll month

**Income Tax Evidence**:
The recorded figures behind a slab-priced income tax deduction for one **Tax Period**: opening taxable earnings, tax already deducted, other income, and the slab. A missing figure blocks the draft; an explicit zero is evidence (ADR-0040).
_Avoid_: TDS percentage (when meaning the slab evidence), Tax history (unrecorded), Opening balance (when meaning anything else)

**Basis Hours**:
A month's working days, excluding Sundays and active holidays, multiplied by the agreement's standard daily hours. It converts **CTC** to the **Hourly Rate** and plays no part in prorating **Monthly earnings** (ADR-0010).
_Avoid_: Standard hours, Capacity (that is net of leave)

**Hourly Rate**:
**CTC** divided by **Basis Hours**. It prices historical **Payroll Slips** and utilization cost, not new slips, which use the **Hourly wage** (ADR-0003, ADR-0010).
_Avoid_: Rate (unqualified)

### Contract and deputation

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

### Attendance and leave

**Attendance Record**:
The human-authored daily attendance entry for one **Employee**: status, in and out times, and overtime. Its status outranks **Punch** evidence, while times on a punched day follow the device (ADR-0007).
_Avoid_: Attendance (ambiguous), Attendance log (when meaning the cell), Punch (when meaning the day)

**Attendance Credit**:
The attendance grid's day count: 1 for a present day or full paid leave and 0.5 for a half. **Weekly Offs**, holidays, absence, and unpaid leave count 0. It does not prorate pay; **Paid Calendar Days** do.
_Avoid_: Payable Day, Paid Calendar Days, Days Paid, Working day

**Payable OT** (historical term):
The retired attendance rule that paid daily excess only above two hours. Every hour past eight now counts, and the attendance grid keeps the label for that total (ADR-0006).
_Avoid_: Daily Overtime (payroll pricing), OT (ambiguous)

**Punch**:
One biometric check-in or check-out event captured by a Smart Office device and attributed to an **Employee** when stored.
_Avoid_: Attendance log (ambiguous), Log entry, Scan

**Device Code**:
The code that links a **Punch** to an enrolled **Employee**. Attribution is fixed when the Punch is stored; re-enrolment affects later Punches only (ADR-0015).
_Avoid_: Employee Code (unqualified — `employees.employee_id` also carries that name), Smart Office code (names the column, not the concept)

**First Punch / Last Punch**:
The earliest and latest **Punch** of one **Employee**'s day, whatever direction the device reported. A lone Punch is a First Punch only. The Attendance Report labels the pair In and Out (ADR-0029).
_Avoid_: In/out times (the Attendance Record's authored times, not these: same words, different evidence), arrival and departure, check-in and check-out

**Time Present**:
The span between an **Employee**'s **First Punch** and **Last Punch** for one day, ignoring those between. A shift counts on the day it began, and a day with one Punch is unknown, not zero. It measures presence, not effort or pay (ADR-0015).
_Avoid_: Logged Hours (the two are not interchangeable — one bills, one measures), Attendance %, Presence hours, Span, Hours present

**Weekly Off**:
A scheduled non-working day: every Sunday and the 2nd and 4th Saturdays of the month (ADR-0004).
_Avoid_: Weekend, Holiday, Sunday-off

**Leave Application**:
An **Employee**'s request for time off, which is pending, approved, or rejected. One Employee's pending and approved applications never intersect.
_Avoid_: Leave (ambiguous), Overlapping leaves (when meaning one person's own collision)

**Leave Year**:
The financial year that leave belongs to, 1 April to 31 March, named by its first calendar year. Leave Year 2026 runs from April 2026 to March 2027.
_Avoid_: Calendar year (for leave balances)

**Paid Leave**:
The standard yearly leave allowance (code `PL`), 21 days by default. Someone who joins during the Leave Year gets a share for the months from joining to March, rounded to the nearest half day. An administrator can change the default or one Employee's total.
_Avoid_: Privilege Leave

**Earned Leave**:
Extra paid days (code `EL`) that an administrator gives to one Employee for a Leave Year. There is no default.

**Leave Overlap**:
Two or more _different_ employees whose `pending` or `approved` applications intersect on at least one calendar date. `rejected` applications never count toward an overlap.
_Avoid_: Concurrent Leave

**Sandwich**:
A **Weekly Off** or holiday run with leave on both sides in one continuous absence. Each enclosed day is deducted as leave (ADR-0005).
_Avoid_: Sandwich holiday, Bridge leave

### Work time

**Work Period**:
One continuous interval worked against a Project Activity assignment, with a recorded start and end. Its duration is derived, and it can cross midnight while remaining one record (ADR-0038).
_Avoid_: Work Session, Shift, Daily Activity Entry, Attendance Record

**Daily Activity Entry** (historical):
An older per-day record of hours without a start or end. It stays as recorded and is never converted into a **Work Period** (ADR-0038).
_Avoid_: Work Period, Estimate, Derived daily slice

**Effective Daily Entries**:
The read-only daily view of worked time that combines **Daily Activity Entries** with **Work Periods** split at midnight IST. It is not a separate log (ADR-0038).
_Avoid_: Canonical Work Period, Raw legacy history (when entries are merged)

**Logged Hours**:
The uncapped total of **Effective Daily Entries** for a person and period, including overtime. It is actual Project effort, not planned time, attendance, or approved **Payable Hours**. An **External Team Member**'s Logged Hours never count toward utilization, billing, cost, or payroll (ADR-0042).
_Avoid_: Manhours (ambiguous), Planned hours, Assigned hours, Payable Hours

**Timesheet**:
A person's month view of worked hours. It uses **Logged Hours**, falling back to **Attendance Record** hours when an **Employee** has none. An **External Team Member** has no fallback (ADR-0042).
_Avoid_: Attendance Record (the daily cell), Logged Hours (the Project effort it
includes), Payable OT (the paid variant)

**Capacity**:
An **Employee**'s available working hours in a period: eight per working day, less approved leave. **Weekly Offs** and mandatory holidays are not working days; optional holidays are (ADR-0003).
_Avoid_: Expected hours, Standard hours (ambiguous), Bandwidth

**Utilization**:
**Logged Hours** as a percentage of **Capacity** for one **Employee** and month. Below 80% is under-used, 80–100% is healthy, and above 100% is overworked (ADR-0003).
_Avoid_: Attendance %, Allocation %, Productivity

### Employee cost

**Monthly Cost**:
The **CTC**-based price of an **Employee** for a month, taken from the one **Salary Profile** that covers it and prorated when employment covers part of the month. Without exactly one covering agreement it is unknown, never zero (ADR-0003).
_Avoid_: Gross, Salary (ambiguous), Hourly rate

**Bench Cost**:
**Monthly Cost** minus **Logged Hours** priced at the **Hourly Rate**. It can be negative for an overworked **Employee**, and is unknown without a covering **Salary Profile** (ADR-0003).
_Avoid_: Fractional cost, Loss, Waste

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
A one-time, reviewed rebuild of Project attribution for a finalized **Payroll Slip** that predates saved allocations. It is always labelled reconstructed, never original (ADR-0016).
_Avoid_: Payroll repricing, Salary Profile estimate, Original allocation

### Company and project cost

**Company Incurred Cost**:
Operating cost recognized for the company in a period, whether paid or unpaid. Includes direct Project costs, Company Overhead, and Unallocated Cost, each counted once.
_Avoid_: Cash paid, Sum of Project totals, PO value

**Incurred Project Cost**:
Employee cost and non-employee expenses recognized for a Project in a period, whether paid or unpaid. Excludes unfulfilled supplier commitments and client order value.
_Avoid_: Cash paid, PO value, Total committed exposure

**Company Overhead**:
Shared operating cost deliberately classified as not directly attributable to one Project. Distinct from a cost whose Project is unknown.
_Avoid_: Unallocated Cost, Bench Cost, Missing project

**Unallocated Cost**:
Recognized cost awaiting reliable classification as a direct Project cost or Company Overhead. Includes Unallocated Employee Cost and non-employee cost awaiting classification.
_Avoid_: Company Overhead, Bench Cost, Zero cost

**Cost Identity**:
The permanent identity of one underlying cost, carried by every later reference to it. One cost has one identity whichever workflow recorded it (ADR-0018).
_Avoid_: Expense number (when meaning identity), Row id, Document number

**Recognition State**:
A direct cost's financial state: draft, pending evidence, recognized, rejected, or cancelled. Only recognized cost is confirmed, and approving an expense does not recognize it (ADR-0018).
_Avoid_: Expense status, Approval status, Paid

**Recognition Period**:
The month a cost belongs to, taken from when the work or service was received. The bill date is a disclosed fallback; order and payment dates never set it (ADR-0018).
_Avoid_: Invoice month, Payment month, Accounting period

**Supplier Cost**:
The recognized cost of one supplier invoice. Payables, receipt copies, and payments refer to it and never create another cost (ADR-0020).
_Avoid_: Payable amount, Payment, Receipt copy

**Service-Period Slice**:
One period's share of a supplier invoice that covers several periods. The slices must total the invoice exactly before it can be recognized (ADR-0020).
_Avoid_: Partial invoice, Split payment, Duplicate invoice

**Cost Accrual**:
Estimated cost for goods or services already received but not yet invoiced. The related invoice replaces the estimate rather than creating a second cost.
_Avoid_: Supplier commitment, Advance, Forecast cost

**Non-operating Item**:
A recorded spend that is an advance, deposit, prepayment, or capital item. It is a balance, not **Company Incurred Cost**. An undecided treatment stays unresolved and is also excluded.
_Avoid_: Operating cost, Fixed asset register, Capitalization decision

**Period Charge**:
An approved consumption, depreciation, or amortization of a **Non-operating Item**, dated in its own month. Only an approved charge becomes **Company Incurred Cost**, and charges never exceed the item's balance.
_Avoid_: Depreciation schedule, Automatic amortization, Payment

**Financial Cost Link**:
A reviewed mapping from a payable, receipt copy, settlement, or funding event to a **Cost Identity**. Only a confirmed link is authoritative (ADR-0020).
_Avoid_: Duplicate expense, Auto-match, Journal entry

**Comparable Period**:
The prior period a month is measured against: the whole prior month for a finished month, or the same first days for an unfinished one. Cost that cannot be placed inside the window makes the change unproven rather than estimated. The [implementation reference](docs/app/reports/company-expenditure-implementation.md) owns the evidence rules.
_Avoid_: Prior month (when the window may be partial), Budget, Full prior period

**Cost to Date**:
Cumulative confirmed cost through the last day of the reported window. One unknown contributing amount makes the total unknown.
_Avoid_: Lifetime cost, Total commitment, Budget consumed

**Project Cost Ranking**:
The ordering of Projects within one currency by monthly cost or by confirmed change against the **Comparable Period**. A Project whose change is unknown is unranked, with its reason.
_Avoid_: Sort order, Priority, Importance

### Cash

**Outward Cash Paid**:
Dated money paid to third parties in a month: **Outward Settlements**, payroll payouts, and **Petty Cash Spend**, each counted once. Internal transfers and funding are excluded (ADR-0023).
_Avoid_: Company Incurred Cost, Funding, Client receipts, Current balance

**Outward Settlement**:
One dated payment against a recorded cost or **Payroll Slip**. It never repeats a payroll payout or petty-cash movement already recorded elsewhere (ADR-0023).
_Avoid_: Second expense, Payroll payout (when meaning the native one), Funding

**Petty Cash Funding**:
Cash moved into the petty-cash float. A cash voucher and its mirrored credit are one funding event, and neither is operating cost (ADR-0021).
_Avoid_: Petty cash expense, Petty cash cost, Advance

**Petty Cash Spend**:
Money actually spent from petty cash. It creates cost once, or settles an existing cost when the receipt is linked to one (ADR-0021).
_Avoid_: Petty cash funding (the voucher side), Cash balance, Payment

**Remaining Supported Funding**:
Petty-cash funding dated in a period minus the spending drawn from vouchers in that period. Spending with no voucher linkage is cost but reduces no funding; unspent funding is never operating cost.
_Avoid_: Petty cash balance, Cash in hand, Unspent expense

### Orders

**Order**:
A client or supplier commitment with an explicit direction. Its number is a display reference, not its identity; two Orders can share one.
_Avoid_: Purchase order (when direction is unknown), PO, Commitment

**Client Order**:
An **Order** from a client, giving a Project its commercial context. Its value is never incurred cost, supplier commitment, or recognized revenue.
_Avoid_: Sales order (when meaning an Order), Client PO value, Revenue

**Supplier Order**:
An **Order** to a supplier. Its unconsumed value is an **Outstanding Supplier Commitment**, not incurred cost.
_Avoid_: Purchase order (when direction is unknown), Supplier cost, Expense

**Order Identity**:
The permanent identity of one underlying **Order**, carried by every invoice, document, and consumption that refers to it.
_Avoid_: PO number (when meaning identity), Row id, Document number

**Outstanding Supplier Commitment**:
The portion of a supplier order not yet recognized as incurred cost. Paying a supplier invoice does not itself create another incurred cost.
_Avoid_: Unpaid invoice balance, Client PO balance, Cash paid

**Legacy Order Copy**:
An order record left in an older store without a reliable direction. It awaits a document-backed review; a matching number or counterparty is not proof. See [order direction and identity](docs/app/reports/order-direction-and-identity.md).
_Avoid_: Duplicate order (when unresolved), Old PO, Archived order

### Financial close

**Financial Close**:
A reviewed company month saved with fixed figures. Afterwards only a **Financial Revision** can change them. Finalizing payroll does not close the month (ADR-0024).
_Avoid_: Payroll finalization, Locked run, Frozen estimate

**Financial Revision**:
An authorized, reasoned correction to a closed month that preserves the closed figures beside the new ones (ADR-0025).
_Avoid_: Edit, Reversal without reason, Rewriting history

**Version-Matched Expenditure Evidence Export**:
The Excel workbook of audit evidence that matches the figures and version shown in the company expenditure report (ADR-0026).
_Avoid_: Unverified export, Filtered company total, Ad-hoc spreadsheet

### Support tickets

**Ticket Department**:
A support team, such as IT, HR, or Admin, that receives employee support requests. It has one designated role whose members handle its tickets.
_Avoid_: Employee department, System role, Individual assignee

**Ticket Handler**:
A member of a Ticket Department's designated role who shares responsibility for its support requests. This responsibility does not grant system administration rights.
_Avoid_: Super-admin, System administrator, Sole assignee
