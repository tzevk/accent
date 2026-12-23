# Payroll — HR / admin operator guide

The month's payroll in one page: what must be true before a run, how a run is
started, locked and paid, and what to check when a number looks wrong.

> **Status (2026-12-16):** the consolidated payroll branch
> `integration/payroll` carries the Salary Profiles workspace (#434), the
> explicit-Pay-Basis payroll workflow (#503, delivered as #504–#515), and the
> contract and deputation settlement work (#517–#523), together with the
> supplementary Frappe-compatible input and output tools under
> `src/server/payroll/`. No production migration, deployment or rollout is
> claimed by this guide; the #434 migration/cutover procedure and its
> verification state are in
> [Salary Profiles migration and rollout](salary-profiles-rollout.md), and
> [ADR-0039](../../adr/0039-payroll-uses-agreed-pay-bases.md) /
> [ADR-0040](../../adr/0040-frappe-payroll-calculation-on-accent-data.md)
> record what was delivered and what was narrowed.

New slips are priced from the **explicit Pay Basis** on the dated Salary
Profile ([ADR-0039](../../adr/0039-payroll-uses-agreed-pay-bases.md),
[ADR-0040](../../adr/0040-frappe-payroll-calculation-on-accent-data.md);
monthly/hourly amendments to [ADR-0010](../../adr/0010-hours-logged-pay-basis.md),
#508–#510). HR chooses Monthly earnings or an Hourly wage independently of
Salary Type. Neither amount is inferred from
CTC or a legacy amount; a missing term blocks that Employee's new slip by
name, never a colleague's.

- **Monthly basis (October 2026 salary-sheet rule):** each earning component
  with `depends_on_payment_days` prorates as `amount × paid calendar days ÷
  days in month` (for example `× 30 ÷ 31`). Every employed calendar day
  counts, including weekly offs and holidays; unpaid leave (`LWP`/`UL`),
  authored absence (`A`) and the unpaid half of a half day are removed.
  Working-day present marks, paid leave and the worked half of a half day
  count once from their Attendance Record, so no second loss-of-pay
  deduction follows. A partial month rounds each prorated earning component
  half-up to whole rupees; a full month keeps the recorded component amount.
  Low project time never reduces monthly earnings. A working day inside
  employment with no Attendance Record blocks the draft until attendance is
  recorded — it is never assumed present or absent.
- **Hourly basis and Daily Overtime:** For each day, the first eight hours are regular and every minute past eight hours is payable overtime (no two-hour minimum). Never combine days to qualify. Hourly staff earn the explicit Hourly wage for regular and overtime minutes. Monthly staff use the client salary-sheet formula `2 × (prorated Basic + DA) ÷ (days in month × 8)` per overtime hour, with the month's overtime amount rounded half-up to whole rupees, paid on top of monthly earnings. Missing Basic + DA evidence blocks that draft (`overtime_basic_da_missing`), never inferred from Monthly earnings. Preview day rows show paise reference amounts; the month total is the whole-rupee payable amount.
- **Whole-rupee totals:** gross earnings are rounded half-up to whole rupees
  like the salary sheet `ROUND(SUM(...), 0)`; component columns keep their
  recorded precision.
- **TDS:** percentage TDS is calculated on gross less bonus. The calculation
  snapshot keeps the unrounded percentage result (`tds_unrounded`) beside
  the applied deduction (`tds`), which is rounded half-up to the nearest
  ₹100; the Payroll Slip and company-sheet deduction details show both.
- **ESIC:** when ESIC is applicable, employee ESIC is 0.75% of gross paid
  (including overtime, bonus and proration), rounded half-up to whole rupees,
  and employer ESIC is 3.25% on the same gross. The sheet charges every
  flagged employee, so the wage ceiling, disability split and stored ESIC
  override amounts do not change the priced amount.
- **Bonus selection:** Generate opens a dialog where HR explicitly opts in
  and chooses the employees who receive their configured bonus; unselected
  employees receive no bonus for that run.
- **Time review first:** project Logged Hours minutes are accepted directly;
  attendance-fallback minutes and missing time price nothing until HR
  confirms them or records a **Confirmed Zero** (Payroll Time Review on the
  Timesheet Report page, #505). Changed inputs stale the confirmation.
  Totals stay unavailable while any day is blocked.
- **Statutory amounts and income tax (#511/#512):** PF, Professional Tax,
  Labour Welfare and income tax are calculated from recorded eligibility and
  evidence on the Salary Profile (employment state, EPS membership,
  exemptions, PF wage election) and, for tax, the HR opening row / explicit
  TDS percentage / reviewed exemption for the Tax Period; ESIC follows the
  gross-paid sheet rule above.
  Missing evidence blocks that draft by name; an explicit zero is evidence
  and prices. Employer contributions are recorded on the slip and never
  deducted from net pay. Accent generates no statutory filing files and
  makes no bank transfers.
- **Drafts (#510):** generation saves a version-1 calculation snapshot
  (terms, time/statutory/tax evidence, components, totals). Valid Employees
  still generate when a colleague is blocked — failures are named.
  Inputs changing after generation flag the draft **stale**; fix the input
  and use that Employee's explicit **Regenerate** action. Saved amounts
  never change silently, and a paid or finalized slip is never regenerated
  or overwritten.

#### Historical slips (pre-#503, ADR-0010 as originally decided)

Slips recorded before the explicit Pay Basis workflow keep their stored
figures forever ([ADR-0009](../../adr/0009-payroll-slip-figures-are-the-snapshot.md));
every reader shows them as stored, February Professional Tax included. They
were priced hours-based:

```
Gross (base)  = Hourly Rate × Logged Hours
Hourly Rate   = CTC ÷ Basis Hours
Basis Hours   = month's working days × std_hours_per_day (legacy default 8)
Logged Hours  = Σ Effective Daily Entries hours, that calendar month
```

- **CTC** there is the agreement's explicit monthly `employer_cost`. A
  present zero is a real agreed CTC, not a request to fall back. Only when
  canonical CTC is absent do readers use the established legacy
  `gross_salary`, then `gross` chain, and they disclose that legacy basis.
  An invalid canonical value is reported as unusable; it is never replaced
  by a legacy amount. The legacy fallback is positive-only, so a stored
  legacy zero is treated as absent, not as an agreed zero. The same
  presence-based rule is used by payroll, the workspace, the utilization
  report and the cost reports. CTC still prices utilization/cost reports;
  it never prices a new explicit-Pay-Basis slip.
- **Working days** there exclude Sundays and active `holiday_master`
  holidays (`getWorkingDaysForMonth`), so Basis Hours changed month to
  month and the rate with them. New agreements require a positive standard
  daily hours value; an older agreement without one keeps the calculation's
  8-hour default. Basis Hours play no part in the Paid Calendar Days proration above.
- **Attendance** (`employee_attendance`) is printed on the slip
  (Total/Present days, PL used, absent days) but added or subtracted no
  money on those slips: no overtime premium, no absence pro-rata. Unpaid
  absence cost pay only because those hours were never logged.
- **Zero logged hours = no hours-based pay** on those slips. Every component
  of the base (basic, da, hra, conveyance, call allowance) was computed from
  the logged hours, so a month with no logs paid nothing for hours worked;
  Other Allowances, bonus and incentive configured on the profile still
  printed and paid on top.
- Rounding there: the slip stored the rate at 2 dp (`hourly_rate`) while the
  money math used the unrounded rate, so a fully logged month paid exactly
  the CTC — ₹25,000 CTC over 208 h paid ₹25,000 for 208 h, not ₹24,999.52
  (which the 2 dp rate 120.19 would produce). Gross rounds to whole rupees
  like every other payroll figure.
- The dashboard/slip **Gross column is the slip's total earnings** — basic,
  da, hra, conveyance, call allowance, other allowances, bonus and
  incentive. The profile's **Other Allowances** sit outside the hours-based
  base on historical slips and are added on top of it; on new slips every
  allowance is priced once through its recorded component.
- **Bonus is earnings, never an employer contribution.** The slip's
  `employer_cost` is total earnings + genuine employer contributions (PF/ESIC/
  MLWF employer, insurance, gratuity, PF admin, EDLI). A ₹1,000 bonus raises
  earnings and employer cost by ₹1,000 exactly once — it is never added to the
  employer-contribution total as well. Payroll lists Bonus under Earnings for
  the same reason.

### Worked examples (new slips)

Monthly, joining on 16 June: 15 Paid Calendar Days of 30, on ₹44,000
Monthly earnings whose components all depend on payment days →
₹44,000 × 15/30 = ₹22,000 earnings, before overtime, allowances,
deductions and any signed Payroll Adjustment.

At ₹200/hour, 9h 59m pays ₹1,600 regular + ₹396.67 overtime; exactly 10 hours pays ₹2,000.
At Basic + DA ₹20,650 for a 30-day month with 30 overtime hours, monthly overtime adds
`ROUND(2 × 20,650 ÷ (30 × 8) × 30, 0)` = ₹5,163 (worked example from the salary-sheet formula).

Historical ADR-0010 worked example (₹26,000 CTC over 208 Basis Hours,
104 Logged Hours → ₹13,000 gross base) describes those slips only; see
"Historical slips" above.

### Salary Profiles workspace

Every Salary Profile write now happens in the dedicated Payroll workspace.
Employee pages keep an authorized salary summary and a link; they do not embed
a salary editor ([ADR-0036](../../adr/0036-effective-dated-salary-revisions.md)).

| Screen                    | Route                                            | Requires       | Purpose                                                                 |
| ------------------------- | ------------------------------------------------ | -------------- | ----------------------------------------------------------------------- |
| Salary Profiles directory | `/admin/payroll/salary-profiles`                 | `payroll:read` | search Employees, choose an as-of date, filter Payroll/Contract/Missing |
| Salary Profile editor     | `/admin/payroll/salary-profiles/[employeeId]`    | `payroll:read` | agreement history, stored terms and permitted actions                   |
| Employee salary summary   | `/employees` row → rupee button → workspace link | `payroll:read` | read-only summary for the requested anchor                              |

`?stream=payroll|contract|missing` preselects the directory tab and
`?date=YYYY-MM-DD` preselects the as-of date. The Payroll navigation group
links **Salary Profiles** and **Contract Pay** to those views, the Payroll Run
header links to the directory, and every Employee hub salary summary links to
the shared editor.
Inactive Employees are hidden by default. Select **Show inactive employees**
to include them in search, counts, and results. **Back to Salary Profiles**
restores the directory's date, pay stream, and inactive visibility.

**Pay stream comes from Salary Type, never Employee Type.** Salary Type
`contract` is the Contract stream; every other supported type is Payroll.
Employee Type remains a directory category. An active Employee with no
covering agreement stays listed and appears under **Missing Profile**.
Missing means no covering canonical or legacy agreement on the as-of date;
ambiguous history is reported separately because it is neither a stream nor a
missing profile.

**Agreement states.** The editor classifies retained agreements against the
as-of date:

- **Current** — covers the as-of date.
- **Scheduled** — starts after it.
- **Previous** — ended before it; read-only.
- **Cancelled** — retained with its cancellation reason; never prices payroll or
  reports and is read-only.

Changing the as-of date does not make an ended agreement correctable or an
already-started agreement cancellable.

The canonical Salary Profile in `employee_salary_profile` is the authoritative
pay agreement. A legacy `salary_structures` entry can still supply a read-only,
period-effective fallback when no canonical agreement covers the date. It is
labelled **Legacy structure**, is never a second writable source, and is never
rewritten into invented canonical history.

**Actions.** The editor exposes only the actions the server will accept:

- **Create Salary Profile** — used when no active canonical agreement exists,
  including after a retained cancellation. With no canonical, legacy or
  recorded-payroll history, the first agreement may use the verified joining
  date; otherwise it starts prospectively on a month boundary.
- **Edit agreement** — a Salary Correction. It keeps the same agreement
  identity and records before/after terms. Only an unused Current or Scheduled
  agreement can be corrected.
- **New Salary Revision** — records a genuine change. It creates a dated
  successor, keeps the predecessor readable, and is offered on the latest active
  canonical agreement. A revision cannot skip a Scheduled successor.
- **Cancel scheduled agreement** — removes an unused future revision from
  effective selection, keeps the retained row and reason, and restores the
  predecessor's coverage up to the next agreement. With more than one future
  revision scheduled, only the chosen unused schedule is cancelled and the
  predecessor reconnects to the next retained schedule. A Current agreement
  cannot be cancelled through this action.

A **Salary Correction is not a hike**, and a **Salary Revision is not a
correction**. The editor reviews before/after terms before either save.

**Dates.** A revision starts on the first day of a month. Current-month
revisions and scheduled dates are permitted only while the target month is not
used by payroll; earlier months are always refused. More than one future month
can be scheduled in chronological order, and effective selection is date-based
without a cron or page visit. Adjoining periods are maintained automatically: the predecessor
ends the day before its successor starts, and operators never edit end dates.
A correction can repair an unused Current or Scheduled agreement without moving
its recorded start; a Current agreement that started in an earlier month cannot
be moved to a new date, and an earlier-month hike is always refused.

The only mid-month start is the first-agreement joining exception. An Employee
with no canonical agreement, no legacy row and no recorded payroll use may start
on the verified joining date, including a mid-month joining date. A later first
agreement starts on a month boundary and cannot precede employment start.
Existing legacy or recorded history disqualifies the joining-date backdate:
legacy-only onboarding starts prospectively on a month boundary, leaving the
historical legacy terms to earlier periods. Date checks use the server payroll
calendar, not the browser timezone.

**Monthly CTC and pay settings.** The explicit **Monthly CTC** is the required
main input and maps to `employee_salary_profile.employer_cost`. Zero is a valid
agreed amount. Missing, non-finite, negative and out-of-range values are
rejected, and a value with more than two decimal places is refused rather than
silently rounded. Standard daily hours must be finite and positive.

`gross`, `gross_salary` and `contract_amount` are retained only as read-only
legacy references. They are not alternative CTC inputs, are never recalculated
from an estimate, and new CTC-first agreements leave them unset. Contract is
a Salary Type (the Contract pay stream), not a pay basis: a contract-stream
agreement uses its own explicit Pay Basis like any other, and a stored
Contract amount is not an alternative pay base. Monthly CTC ÷ Basis Hours ×
Logged Hours prices only historical ADR-0010 slips.

**Explicit Pay Basis terms (#504).** The dated agreement also records
`pay_basis` and either `monthly_earnings` or `hourly_wage` on the same `employee_salary_profile` table, for
the existing rows as well as new ones; nothing is backfilled or inferred.
An agreement with no Pay Basis is legacy: its terms stay missing until HR
records them (correct the unused agreement, or a new Revision once payroll
has used it), and a missing term blocks only that Employee's new slip.
Statutory eligibility evidence (employment state, EPS membership,
disability/exemption flags, PF wage election, date of birth/gender where a
rule needs it) is likewise recorded on the dated agreement (#511); the
income-tax opening figures for a Tax Period are recorded in the HR panel on
the Payroll Run page (#512), where an explicit zero is evidence and a
missing figure blocks by name.

The editor groups the supported terms by agreement dates and monthly CTC,
pay components and their amount overrides, applicability flags, leave
entitlement with loan and advance, Contract terms where Contract applies,
Remarks, and read-only recorded legacy amounts. A revision copies the
predecessor's supported settings unless changed. Missing and genuine zero
values stay visually distinct. A blank component override uses the Component
Rate default; a recorded zero is an explicit override. PL entitlement is the
agreement's stored contractual days, not live attendance-derived usage, and
saving salary terms never writes that usage.

**The saved Payroll Slip is the recorded snapshot.** Saving salary terms never
regenerates or reprices an existing slip, including a draft. A slip keeps the
amounts recorded when it was generated. The editor shows no hourly estimate;
payroll pricing happens in the Payroll run. To change recorded pay: fix the
terms, then use the stale draft's explicit **Regenerate** action; for an
unpaid finalized month, super-admin Reopen → delete the affected slip(s) →
Generate again; for a paid slip, record a signed Payroll Adjustment into a
later open month — the paid slip itself is never rewritten.

**Payroll-use protection is permanent.** Committed generation (including a
draft slip) and committed finalization record durable Employee/month/agreement
use evidence. Deleting a draft slip, reopening a finalized run or cancelling
another agreement does not remove that evidence or unlock the month. Previewing
payroll marks nothing used, and a failed or rolled-back generation records no
use. Generating or finalizing a future payroll month records use for that
month, so it can block cancelling or moving the Scheduled agreement that covers
it before the month arrives. A used agreement can still be superseded by a
later revision in an unused month. If prior use has no provable month, all
timeline writes are blocked until the ambiguity is reviewed.

**Conflicts and recovery.** Every write carries the timeline version the editor
loaded. A stale save returns a conflict and preserves the draft. **Reload latest
terms** keeps the fields you changed and refreshes untouched fields. Review the
result again before saving. Conflicting start dates, overlaps and ambiguous
history are refused instead of overwriting another operator. Duplicate
submissions are disabled while a save is in flight.

**Unsaved salary changes.** A dirty draft is guarded on every exit path.
In-app links and mode changes (opening another agreement, starting a new
agreement, revision or cancellation, or switching the viewed terms) warn with a
confirmation prompt before discarding the draft. Browser Back opens an in-app **Unsaved salary changes**
panel with **Stay** and **Discard**: Stay keeps the draft and re-arms the guard;
Discard leaves to the previous page, or to the workspace when there is no page
behind the editor. Reload, tab close and address-bar navigation use the
browser's `beforeunload` confirmation. Escape on the panel chooses Stay.

**Concurrent salary writes.** Salary changes are serialized per Employee. The
salary-write protocol uses explicit READ COMMITTED, so independent Employees do
not share the eligible-start/use-index gap locks that produced a
cross-Employee deadlock under REPEATABLE READ. The per-Employee mutex,
`FOR UPDATE` current reads, expected-version conflicts and atomic audit/use
writes are unchanged. There is no retry loop and no global serialization; do not
change the session or server-wide isolation level. The shared helper/caller
opt-in and rollback consequences are recorded in
[Salary Profiles migration and rollout](salary-profiles-rollout.md#salary-write-isolation).

**Permissions.** `payroll:read` admits the directory and editor. Creation,
correction and revision require `payroll:update`; scheduled cancellation
requires `payroll:delete`; super admins bypass. The admin shell admits a
payroll-only reader without granting any salary data of its own, and every API
authorizes each request. `employees:read` alone neither opens the workspace nor
shows the salary summary, and employee access never grants salary write.

## The month's lifecycle

```mermaid
flowchart LR
  M[Master data<br/>profiles, rates, holidays] --> H[HR reviews time<br/>Payable Hours / Paid Calendar Days]
  H --> G[Generate<br/>creates draft run]
  G --> R[Review slips<br/>dashboard + slip document]
  R --> F{Finalize<br/>completeness gate}
  F -->|locks the month, both streams| P[Payments<br/>per-slip or Mark month paid]
  P --> D[paid badge<br/>derived at 100% paid]
  F -. super-admin Reopen, blocked if any slip paid .-> G
```

One Payroll Run covers the whole month, both pay streams. There are no
off-cycle runs: a correction after payment flows into a later month's slip
as a signed Payroll Adjustment (#515), never as a rewrite of the paid slip
([ADR-0008](../../adr/0008-payroll-run-lock-and-route-tree.md)).

## Entry points

To find a generated slip, open **HR → Payroll Slips**. Choose the month and pay stream, then search by employee name or code. Select **View slip** to print or download the PDF. Returning to the list keeps the same filters. You can also open a slip directly from **HR → Payroll Run**.

| Screen                                         | Route                                             | Who                        | What they do                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Payroll Run (dashboard)                        | `/admin/payroll`                                  | admin, super-admin         | month picker, Payroll\|Contract toggle, Generate, Finalize, Reopen, Mark month paid, exports, per-employee review |
| Payroll Slips                                  | `/admin/payroll/slips`                            | `payroll:read`             | find generated slips by month, stream, employee name or code                                                      |
| Payroll Slip                                   | `/admin/payroll/slips/[id]`                       | `payroll:read`             | the printable slip document (Print, Download PDF)                                                                 |
| Component Rates / DA Rates                     | `/admin/payroll/rates`, `/admin/payroll/rates/da` | admin, super-admin         | effective-dated component rates: allowances, PF/ESIC/PT/MLWF, insurance, bonus, incentive, TDS                    |
| Salary Profiles (workspace)                    | `/admin/payroll/salary-profiles`                  | `payroll:read`             | search Employees, filter Payroll/Contract/Missing, open the editor                                                |
| Salary Profile editor                          | `/admin/payroll/salary-profiles/[employeeId]`     | `payroll:read`             | dated agreements, monthly CTC, settings, overrides, history and permitted actions                                 |
| Contract Pay view                              | `/admin/payroll/salary-profiles?stream=contract`  | `payroll:read`             | the same workspace filtered to Salary Type `contract`                                                             |
| Salary-slip table (per-slip payment + remarks) | `/reports`                                        | payroll-permissioned users | `PUT /api/payroll/slips` per slip                                                                                 |
| My Payroll Slips                               | `/user/payslips`                                  | employee                   | own finalized slips + PDF                                                                                         |
| Daily hours entry                              | project → Edit → **My Activities** tab            | employee / PM              | project minutes behind Payable Hours (`daily_entries` / Work Periods)                                             |
| Payroll time review                            | Timesheet Report page → HR review panel           | `payroll:update`           | confirm attendance-fallback minutes or a Confirmed Zero per day (#505); no Employee submission                    |
| Payroll adjustments                            | Payroll Run page → **Payroll adjustments** form   | `payroll:create`           | record a signed correction from a paid slip into a later open month (#515); lists unavailable destinations        |

> **Status (2026-10-06):** the **Payroll Slips** card on `/user/dashboard` is
> hidden because the feature is not final
> ([PR #303](https://github.com/tzevk/accent/pull/303)); the `/user/payslips`
> route and the payroll APIs are unchanged.

`/admin/*` requires super-admin or role code `admin` (`src/app/admin/layout.tsx`);
every payroll API additionally checks `RESOURCES.PAYROLL` (generate needs
`CREATE`, listings `READ`), and only a super-admin may reopen. Old payroll URLs
(`/admin/salary-sheet`, `/admin/salary-slip`, `/admin/payroll-schedules`,
`/admin/da-schedule`) permanently redirect.

## Before the run — prerequisites

| Prerequisite                                                                                       | Where                                                                                | If missing                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Joining Date (or Hire Date), plus Exit Date for a leaver                                           | `/employees` — employment details                                                    | Missing or inconsistent dates require review. Do not use the date the record was entered as the joining date.                                                                                                                                                                                                                                                                                |
| Salary Profile with explicit Pay Basis terms and statutory eligibility evidence                    | `/admin/payroll/salary-profiles` — the Employee's editor                             | A missing or conflicting term (Pay Basis, Monthly earnings/Hourly wage, statutory evidence) blocks that Employee's new slip by name; CTC and legacy amounts never supply it. No covering canonical agreement → nothing to price; the legacy `salary_structures` fallback does not price new explicit-basis slips. Competing covering agreements block as ambiguous rather than choosing one. |
| Component Rates for the month                                                                      | `/admin/payroll/rates`                                                               | DA reads the month's Component Rate. PF/ESI/PT/LWF price from the built-in statutory rules against recorded eligibility (#511); a rate row never substitutes for missing evidence.                                                                                                                                                                                                           |
| Holidays published                                                                                 | Attendance → Holiday Master                                                          | Weekly offs + active holidays form the Timesheet Report calendar behind Paid Calendar Days; an unpublished holiday counts as a working day there.                                                                                                                                                                                                                                            |
| Attendance entered                                                                                 | Attendance module                                                                    | Monthly basis: a working day inside employment with no Attendance Record blocks Paid Calendar Days (`null`) by name until recorded. Company-grid attendance counts are current records for display; they never reprice a slip.                                                                                                                                                               |
| Login account linked to the employee (`users.employee_id`), or `employee_id` on the assignment row | User Master / employee record                                                        | Assignment rows resolve by `employee_id`, then the linked user's employee. An unresolvable row cannot establish payroll ownership.                                                                                                                                                                                                                                                           |
| Payable Hours reviewed                                                                             | project → Edit → **My Activities**, then HR time review on the Timesheet Report page | Project minutes are accepted directly; attendance-fallback or missing time prices nothing until HR confirms it or records a Confirmed Zero. Unreviewed time blocks that Employee's pricing (totals unavailable); valid colleagues still generate. Missing time is never silently zero.                                                                                                       |
| Income-tax evidence for the Tax Period                                                             | Payroll Run page → income-tax evidence panel (#512)                                  | Explicit TDS percentage (zero valid), reviewed exemption, or opening figures + prior slips in the period. Missing/unavailable figures block that draft by name (`income_tax_evidence_missing` / `income_tax_history_missing`); nothing defaults to zero tax.                                                                                                                                 |

## Running the month

1. Open `/admin/payroll`, choose the month, pick the **Payroll** or **Contract**
   stream.
2. **Generate Payroll Slips** (`POST /api/payroll/generate`) — creates the month's Payroll Run as `draft` on first use.
   It generates slips for eligible Employees in the selected pay stream using the shared monthly employment rule.
   The covering canonical Salary Profile supplies the terms; a legacy
   `salary_structures` row never supplies missing explicit Pay Basis terms
   for a new slip (ADR-0001/ADR-0040).
   **Employees who already have a slip are skipped** (`results.skipped`) — generation never silently overwrites one.
   Blocked Employees return as named failures beside the generated slips; fixing a colleague never waits on them.
   To recompute a draft, use that Employee's explicit **Regenerate** action on the dashboard
   (`{ employee_id, month, regenerate: true }`): it replaces the draft only after the new
   calculation prices ready, in the same transaction. For an unpaid finalized month, reopen first.
   `{ employee_id, preview: true }` checks the same eligibility and calculates one slip without saving it.
   A committed generation writes each slip's exact source-qualified agreement
   identity and durable Employee/month use in the same transaction. A preview
   writes neither, and a failed generation rolls both back. Competing covering
   agreements, missing/conflicting explicit Pay Basis terms, unreviewed time,
   and missing statutory or
   income-tax evidence refuse that Employee with a named blocker and
   corrective action — never by choosing a row, inferring from CTC, or
   silently pricing zero.
3. **Review**: start on **Overview** for blockers and stale drafts.
   Open **Employees** for the roster, slip amounts and saved calculation.
   Select **View slip** to review payment days, earnings, deductions and net pay.
   **Print Preview** shows the printable document.
   Review **Overtime Calculation** and **Attendance & Salary Calculation** before finalizing.
   Open **Accounting & Payment** for tax evidence, adjustments and individual payments.
4. **Finalize Payroll Run** — review the **Payroll completeness** section before confirming.
   Eligibility follows employment dates for the selected month, across both pay streams.
   A November joiner is excluded from October, even with a backdated Salary Profile.
   A person entered in November who actually joined in October can still belong to October.
   Employees who left during October remain eligible for October, even if now inactive.
   Finalization refuses and names employees with missing profiles, missing slips, or employment dates needing review.
   Slips outside the eligible set also require correction.
   Joining Date takes precedence over Hire Date; Exit Date includes the final employed day.
   Select the Salary Profile covering the later of employment start and the month's first day.
   Under the run lock, finalization rechecks both streams once more — stale
   drafts, unresolved inputs and missing slips included — names every blocker
   (`stale_employees` included), then freezes the roster and publishes the
   whole month once. A stale draft refuses finalization as it stands:
   regenerate that Employee explicitly first.
   Finalization saves the validated employee roster and freezes Project allocations atomically.
   It also records durable source-qualified use for every member of the frozen
   roster, retained after those slips are deleted or the run is reopened.
   If any step fails, the run lock, snapshots and use evidence all roll back.
5. **Pay** — per-slip `pending/processed/paid/hold` + date + reference from
   `/reports`, or the dashboard's **Mark month paid** with a payment date for
   outstanding slips across Payroll and Contract. Confirm the remaining count and date.
   Already-paid slips keep their payment dates and references.
   Accent records the payment and its date; it makes no bank
   transfers. The moment any slip is paid the month can no longer be reopened.
   The run badge reads `paid` automatically only when 100 % of
   the month's slips are paid (derived, never stored).
   Payment does not establish roster completeness for a historical run without a saved roster.
6. **Export** — **Export Excel** (`/api/payroll/export-sheet`, payroll grid or
   the 5-column contract sheet) and **Download All PDFs**
   (`/api/payroll/bulk-pdf`). A single slip's PDF goes through the same endpoint
   scoped to its employee. Dashboard, PDFs, Excel and the employee's own view
   all show the same recorded amounts, February included: a February slip
   whose stored Professional Tax is not ₹300 still reads at its stored PT,
   deductions and net in every output.
7. **Correcting pay** — two different corrections, never mixed up:
   - **Unpaid month:** super-admin **Reopen** returns the run to `draft`
     (refused while any slip in the month is paid), then delete the affected
     slip(s) on `/reports` (**Delete** per row, or **Delete all**), then
     **Generate Payroll Slips** again — or, while the run is still a draft,
     use the affected Employee's explicit **Regenerate** action. Slip
     deletion is refused while the month's run is locked. Deletion does not
     remove the durable use evidence, so the month stays protected against
     current-month salary rewrites. A Salary Correction or Salary Revision
     never regenerates existing slips, including drafts.
   - **Paid slip:** the month is never reopened and the paid slip is never
     rewritten. On `/admin/payroll`, record a **Payroll Adjustment**: pick
     the original paid slip, enter the signed amount (+ adds pay, − recovers
     pay), the reason and a later target month. It prices exactly once into
     that later slip, shown separately with its source slip and reason;
     retrying the same submission replays the same record instead of paying
     twice. If the target month cannot receive it (Employee departed or not
     yet joined, target month locked or its slip already paid), the
     adjustment stays listed as **unavailable** for resolution — it is never
     dropped and never priced into anyone else's slip.
     Every run transition, payment change, slip deletion, salary creation,
     correction, revision, cancellation and Component Rate edit is written to
     `payroll_audit_logs` with performer and old → new values; a Payroll
     Adjustment records its actor, reason and source slip with it.
8. **Employees** see their slips at `/user/payslips` once the month's run is
   finalized (months with no run row — historical slips — stay visible).

### Supplementary Frappe-compatible tools

The same branch carries API-only tools under `src/server/payroll/`: reviewed
input overrides and Timesheet approvals at `/api/payroll/frappe-inputs`, draft
line adjustment and recalculation at `/api/payroll/slips/adjust`, later-month
corrections at `/api/payroll/corrections`, accounting journals at
`/api/payroll/journals`, and EPF/ECR/ESI/LWF plus TDS review files at
`/api/payroll/statutory` and `/api/payroll/statutory/tds`. Canonical Payroll Run
generation still prices slips through `src/server/payroll-drafts/` from the
explicit Pay Basis on each Salary Profile; these endpoints do not replace it.

### Company sheet grid (Payroll stream)

The **Payroll** stream displays the company's 51 column captions, verbatim and
in company order. **Employee Code** and **Full Name** stay frozen while the
remaining columns scroll horizontally; headers stay visible and the scroll area
is bounded so the page controls never move out of reach. The grid has one row
per generated Payroll Slip. A month without generated slips stays empty, and
the separate **Payroll completeness** section remains the roster and eligibility
check — the grid's rows are not evidence of roster completeness.

Amounts are the **generated Payroll Slip snapshot**. Attendance counts are
**current Attendance Records**, which can change after generation. Expanding a
row shows **Current attendance** with the notice that amounts are fixed to the
generated Payroll Slip, the attendance summary, reconciliation state, leave-code
breakdown, review notes, payment state and date, and recorded deductions.
Zero-value recorded deductions sit behind a disclosure, and deductions without
a company column carry a **Not in columns** marker.

- A missing or unsupported value reads **Not available**. It never becomes a
  blank cell or a zero. A genuine recorded zero still displays as `0.00` or
  `₹0.00`.
- **Company Days Paid** = Days Present + Leave + Paid Holiday + WeekOff. It is
  not the grid's **Attendance Credit**, which counts weekly offs and holidays as 0.
- **OT Hours** are current attendance overtime hours under the payable-overtime
  gate. They are not **Logged Hours**, and they do not add days or change pay.
- The row footer totals the supported monetary columns: **BASIC**, **DA**,
  **HRA**, **CONVEYANCE ALLOWANCE**, **CALL ALLOWANCE**, **OTHER ALLOWANCE**,
  **BONUS**, **INCENTIVE**, **PROVIDENT FUND**, **ESIC**,
  **PROFESSIONAL TAX**, **TAX DEDUCTED AT SOURCE**, **RETENTION AMOUNT**,
  **GROSS**, **TOTAL DED** and **NET SAL**. These use the same recorded cell
  values as the rows. If any row's supported value is missing, that column's
  total reads **Not available** rather than a partial or invented figure.
  Attendance, rate, identity, and unsupported columns never acquire a zero
  total.
- If the Employees read fails, UAN, PF No., ESIC No. and the dependent
  attendance counts read **Not available** with a source warning; they are not
  reported as "not recorded". Known name, Employee Code, Designation, Total
  Days and every recorded money amount stay visible. A successful read that
  genuinely lacks an identifier still reads **Not available** as missing data.
- Click **Full Name** to open the existing Payroll Slip document.
- Generate, Finalize, Reopen, payment, Excel export and bulk PDF keep their
  existing roles. Contract keeps its existing table and columns. Exports and
  Payroll Slip documents are unchanged by this grid.

### Historical roster stability

Newly finalized runs save the full validated Payroll Run Roster, not just the employees who happen to have slips.
Later employee or Salary Profile edits do not change that saved set.
Reopen returns an unpaid run to live eligibility review; re-finalization saves another roster version.
Earlier versions remain preserved.

Historical finalized runs without a saved roster show **roster unavailable**.
The application does not invent original eligibility from today's employee records.
Recorded slips and frozen allocations remain intact.
Late-discovered work outside a saved roster remains visible in the cost report with unknown employee cost.
Review it with the payroll owner; paid runs cannot reopen, so a correction to an already-paid slip belongs in a later open slip as a signed Payroll Adjustment — never by repricing the paid slip.

## When a number looks wrong

| Symptom                                    | Cause                                                                                                                                                                              | Fix                                                                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ₹0 net pay                                 | Hourly: confirmed zero / no reviewed Payable Hours. Monthly: every day unpaid, or Paid Calendar Days blocked. Historical hours-based slips: no logged hours                        | Review/confirm the time (or record attendance), then Regenerate the draft; for an unpaid finalized month Reopen → delete on `/reports` → Generate. Never treat missing time as zero |
| Rate differs from last month               | Hourly wage, Monthly earnings or the number of days in the month changed, or the slip is a historical CTC÷Basis Hours slip (rate follows the month's working days)                 | Compare against the agreement's recorded terms on the snapshot inspector; a changed term flags the draft stale — Regenerate explicitly                                              |
| Draft blocked by name                      | Missing/conflicting Pay Basis term, unreviewed fallback or missing time, or missing statutory/income-tax evidence                                                                  | Fix the named input (terms, time review, eligibility evidence, or tax opening/exemption). Only that Employee is blocked; valid colleagues still generate                            |
| Draft flagged stale                        | Terms, time, statutory/tax evidence or a pending Payroll Adjustment changed after generation, or the slip predates snapshot v1                                                     | Review the reason, then that Employee's explicit **Regenerate** — never finalize a stale draft as it stands                                                                         |
| Adjustment shows unavailable               | Target month locked or its slip paid, or the Employee had left/joined outside the target month                                                                                     | Resolve the destination (a later eligible open month); the traced record stays listed — never drop it, never price it into another Employee's slip                                  |
| `Hrs Logged 0` / `Rate —` on an old slip   | Slip generated before the hours basis existed (columns NULL)                                                                                                                       | Historical snapshot — leave it, or regenerate a draft month                                                                                                                         |
| Gross ≠ CTC                                | New slips: Gross is the priced explicit components — CTC is not a pay input. Historical slips: pay followed logged hours; CTC was the _full month_ equivalent (`full_month_gross`) | Expected either way; check the basis named on the slip's snapshot                                                                                                                   |
| Employer cost counts a bonus twice         | A slip generated before the #305 correction stored the double count in its snapshot                                                                                                | Historical snapshot — correct it only via Reopen → delete the slip on `/reports` → Generate                                                                                         |
| Finalize refuses                           | Missing profiles/slips, employment-date issues, or slips outside monthly eligibility                                                                                               | Review the named employees. Correct dates/profiles, then generate missing slips or remove incorrect draft slips.                                                                    |
| Reopen refused                             | A slip in the month is paid, or you are not a super-admin                                                                                                                          | Unpaid corrections: super-admin Reopen → delete → Generate/Regenerate. Paid corrections: signed Payroll Adjustment into a later month (#515)                                        |
| Slip deletion refused                      | The month's run is finalized/paid                                                                                                                                                  | Reopen first (super-admin)                                                                                                                                                          |
| Edit agreement is unavailable              | Payroll used the agreement or its month, it is Previous/Cancelled, or it is a Legacy structure                                                                                     | Read-only by design. Use **New Salary Revision** on the latest active agreement in a later unused month; do not delete history                                                      |
| New Salary Revision is refused             | Earlier month, used target month, a Scheduled successor would be skipped, or a stale timeline                                                                                      | Choose an unused later month; revise the latest agreement; reload latest terms before retrying                                                                                      |
| Cancel scheduled agreement is unavailable  | The agreement is Current, already used, or not the future schedule being cancelled                                                                                                 | Cancellation is only for an unused Scheduled agreement; correct an unused Current agreement or supersede it with a revision                                                         |
| Salary summary says unavailable            | No covering canonical or legacy agreement exists for that Employee and date                                                                                                        | Open the workspace and review the gap; add an agreement only from a permitted date, and never infer today's pay                                                                     |
| Salary summary says ambiguous              | Two or more active agreements cover the same date                                                                                                                                  | Review the conflicting agreement history; new writes in the affected range are refused until it is resolved                                                                         |
| CTC reads not recorded or invalid          | No explicit canonical CTC exists, or the stored canonical value is unusable                                                                                                        | Record an explicit monthly CTC. A labelled legacy gross is reference only; never treat missing as zero                                                                              |
| Salary terms differ from a saved slip      | The slip is a recorded snapshot; the editor shows the latest agreement terms                                                                                                       | Expected. Regenerate a draft explicitly, reopen→delete→Generate an unpaid finalized month, or record a Payroll Adjustment for a paid slip                                           |
| Utilization range says Mixed salary causes | The range's unpriced months have different salary causes                                                                                                                           | The range is counted incomplete and excluded from priced totals; read each month's cause. A single month never reads mixed, and no cause is a zero                                  |
| Company column shows `Not available`       | No recorded value or confirmed company mapping exists for that field                                                                                                               | Expected. It is not a zero; do not infer a value from a similar field or current profile                                                                                            |
| Attendance counts differ from the slip     | The grid shows current Attendance Records; the Payroll Slip keeps its frozen snapshot                                                                                              | Expected. Pay follows the recorded Payroll Slip; attendance display changes do not reprice it                                                                                       |
| Days Paid differs from Attendance Credit   | Company Days Paid includes paid leave, holidays and Weekly Off; Attendance Credit counts weekly offs and holidays as 0                                                             | Expected. Neither figure reprices a slip                                                                                                                                            |

## Where the code lives

| Concern                                                            | File                                                                                           |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Historical pay formula, earnings split (pre-#503 slips)            | `src/utils/payroll-calculation.js`                                                             |
| Explicit-Pay-Basis draft pricing, statutory + tax, snapshot        | `src/server/payroll-drafts/` (`calculate.ts`, `statutory.ts`, `india-income-tax.ts`)           |
| Monthly Paid Calendar Days preview                                 | `src/server/payroll-monthly/`                                                                  |
| Payable Hours classification, HR time review, daily overtime split | `src/server/payroll-time/`, `src/app/api/payroll/time-review/route.ts`                         |
| Signed Payroll Adjustments from paid slips (#515)                  | `src/app/api/payroll/adjustments/route.ts`, `src/components/payroll/PayrollAdjustmentForm.tsx` |
| Server orchestration: generation, batch/insert, regeneration       | `src/utils/payroll-calculator.js`, `src/app/api/payroll/generate/route.js`                     |
| Run lock, completeness gates, paid derivation                      | `src/app/api/payroll/_lib/payroll-run.js`, `runs/{finalize,reopen,mark-paid}/route.js`         |
| Monthly employment eligibility and saved Payroll Run Roster        | `src/lib/payroll-run-roster.ts`, `drizzle/history/20261109120000_payroll_run_rosters.ts`       |
| Generate / preview API                                             | `src/app/api/payroll/generate/route.js`                                                        |
| Slips listing + payment update                                     | `src/app/api/payroll/slips/route.js`                                                           |
| Company-sheet pure read model                                      | `src/lib/payroll-company-sheet.ts`                                                             |
| Company-sheet listing projection                                   | `src/app/api/payroll/_lib/company-sheet-projection.ts`                                         |
| Company-sheet grid (Payroll stream)                                | `src/components/payroll/PayrollCompanySheetGrid.tsx`                                           |
| Slip figures shared by every reader                                | `src/lib/payroll.js`                                                                           |
| Slip document (screen) / PDF                                       | `src/components/payroll/PayrollSlipDocument.jsx`, `src/lib/slip-pdf.js`                        |
| Salary directory, batch and resolve reads                          | `src/lib/salary-profile-directory.ts`                                                          |
| Salary command core (create/correct/revise/cancel)                 | `src/lib/salary-profile-commands/`                                                             |
| Timeline/use store and serialization                               | `src/lib/salary-profile-store.ts`, `src/lib/salary-profile-timeline.ts`                        |
| CTC resolution shared by payroll and reports                       | `src/lib/salary-ctc.ts`                                                                        |
| Workspace UI                                                       | `src/components/salary-profiles/`                                                              |
| Salary Profile route                                               | `src/app/api/payroll/salary-profile/route.ts`                                                  |
| Salary schema, use ledger and conservative backfill                | `drizzle/history/20261115140000_salary_profile_revisions.ts`                                   |
| Salary-use rollout audit CLI                                       | `scripts/payroll/salary-use-backfill.ts`                                                       |
| Hours-basis slip columns (ADR-0010)                                | `drizzle/history/20260925120000_add_slip_hours_basis_columns.ts`                               |

The historical manifest orders `20261109120000_payroll_run_rosters.ts`
before `20261115140000_salary_profile_revisions.ts`. On a fresh database,
`npm run migrate` runs the translated callbacks in that order. On an existing
database, it verifies and imports the exact applied Knex prefix, records
Drizzle hashes without replaying that prefix, then applies pending migrations.
Unknown or untracked state stops the run. Ensure both migrations are applied
before starting application code that depends on them. Use `npm run migrate`
for development and verify `npm run migrate:status`, separately from any
application deployment. For a staged production cutover, use the reviewed
`--through` command in
[Salary Profiles migration and rollout](salary-profiles-rollout.md#cutover-order).
Never put a migration in a build or Vercel deployment. The salary migration
adds the timeline/use tables, agreement cancellation state, slip provenance
and audit actions, and backfills conservative use evidence; it does not rewrite
existing agreements, slips, rosters or salary audit rows. See
[Salary Profiles migration and rollout](salary-profiles-rollout.md) for the
cutover order and rollback limitations.

## Related

- [ADR-0010](../../adr/0010-hours-logged-pay-basis.md) — historical CTC-hours
  formula, as amended 2026-12-13 for explicit monthly/hourly pricing,
  statutory amounts, tax evidence and paid corrections in new drafts.
- [ADR-0039](../../adr/0039-payroll-uses-agreed-pay-bases.md) — agreed Pay
  Bases; delivered as amended 2026-12-13 (whole-month finalization, HR time
  review, Payroll Adjustments; no submitted Timesheets or bank entry).
- [ADR-0040](../../adr/0040-frappe-payroll-calculation-on-accent-data.md) —
  Frappe payroll rules on Accent data; statutory filing files narrowed out
  2026-12-13.
- [ADR-0006](../../adr/0006-payable-ot-gate-coexists-with-timesheet.md) — the
  former > 2h Payable OT gate is superseded by the 2026-12-17 client salary-sheet
  amendment; attendance and payroll now pay every overtime hour past 8h/day.
- [ADR-0009](../../adr/0009-payroll-slip-figures-are-the-snapshot.md) — a slip's
  figures are its snapshot; readers never re-price it.
- [ADR-0008](../../adr/0008-payroll-run-lock-and-route-tree.md) — Payroll Run
  lock, route tree, audit.
- [ADR-0001](../../adr/0001-payroll-salary-profile-canonical.md) — Salary
  Profile is canonical; `salary_structures` is legacy fallback.
- [ADR-0036](../../adr/0036-effective-dated-salary-revisions.md) — dated Salary
  Revisions, unused-entry corrections and payroll-use protection.
- [Salary Profiles migration and rollout](salary-profiles-rollout.md) — schema
  ordering, backfill review, ambiguity handling and rollback limits.
- [Daily activity entries](../../explanations/activity-daily-entries.md) — the
  `daily_entries` data model and every write path for logged hours.
- [RBAC permissions system](../../explanations/RBAC_PERMISSIONS_SYSTEM.md) —
  payroll permissions.
- [GLOSSARY](../../../GLOSSARY.md) — CTC, Basis Hours, Hourly Rate, Logged
  Hours, Payroll Slip.
