# Documentation

Start with the guide for the task. Use decision records to understand the rules behind it.
Audit findings and plans describe a recorded state, not proof of current behavior.

## Repository map

Use the [repository map](map/README.md) before inspecting or changing repository files.
Its folders mirror the repository root, including `src/app/`, `e2e/`, scripts, and migrations.
Guides explain responsibilities, architectural boundaries, and workarounds, then link the owning rules and decisions.
Follow [map maintenance](../CODING_STANDARDS.md#architecture-map) when that context changes.

## Application guides

| Task                                                         | Guide                                                                                           |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Operate payroll and check employee entry points              | [Payroll operator guide](app/payroll/operator-guide.md)                                         |
| Create, correct or revise a Salary Profile                   | [Salary Profiles workspace](app/payroll/operator-guide.md#salary-profiles-workspace)            |
| Migrate salary agreements and cut over payroll               | [Salary Profiles migration and rollout](app/payroll/salary-profiles-rollout.md)                 |
| Work Leads, ownership, and the legacy review flow            | [Lead operator guide](app/leads/operator-guide.md)                                              |
| Run local MariaDB, leads integration, or browser smoke       | [Local database operations](agents/local-database.md)                                           |
| Review a change against incident-backed checks               | [Reliability checks](agents/reliability-checks.md)                                              |
| Set up and operate ticket email notifications                | [Resend ticket email setup](app/tickets/resend-setup.md)                                        |
| Confirm ticket email delivery and keep an audit trail        | [Delivery webhooks and audit trail](app/tickets/delivery-audit-webhooks.md)                     |
| Understand project view and edit screens                     | [Project view/edit conformity](app/projects/view-edit-conformity.md)                            |
| Compare project platforms with Accent's engineering workflow | [Project platform comparison](app/projects/project-platform-comparison.md)                      |
| Understand project manhours                                  | [Project Manhours tab](app/projects/tabs/ProjectManhoursTab.md)                                 |
| Understand the Timesheet report                              | [Timesheet implementation](app/reports/timesheet-implementation.md)                             |
| Understand Manhours Billing                                  | [Manhours Billing implementation](app/reports/manhours-billing-implementation.md)               |
| Understand Client Balance                                    | [Client Balance implementation](app/reports/client-balance-implementation.md)                   |
| Understand project expenditure accounting                    | [Project expenditure accounting (research note)](app/reports/project-expenditure-accounting.md) |

## Cash vouchers

- Create vouchers at `/admin/cash-voucher/new`.
- Edit vouchers at `/admin/cash-voucher/edit/[id]`.
- Voucher number is editable on new. It is read-only on edit.
- Set the voucher date and paid-to. Project is optional; choose **No project** to clear it.
- Each line has bill date, bill number, and account head.
- Each line has a rupees input. It allows decimals.
- Each line has a paise input. It takes whole numbers 0-99.
- Each line has a description from the list.
- Choose cash or cheque. Total and amount in words fill in by themselves.
- Sign-off has prepared, checked, approved, and receiver fields.
- Print opens the voucher in a new tab. It starts printing.
- Use Print or Save as PDF in the print window.
- In Chrome or Edge, open **More settings** and turn off **Headers and footers**.
- This removes the browser's date, title, URL, and page number.
- The preview shows this printing tip. The tip does not appear on the printed voucher.
- The sheet is A4 portrait with 4mm top, right, and bottom margins and a 20mm left binding margin for ISO 838 binder holes.
- The framed voucher occupies the top half at 186mm wide by 140.5mm tall, leaving 4mm clear before the centre cut.
- A dotted **Cut here** guideline marks the centre of the sheet, 4mm from the voucher edge and centred in the 8mm gap when two vouchers print.
- In the print preview, use **Add another voucher** to place a second voucher in the bottom half. The two vouchers are 8mm apart, centred on the half-page cut.
- Long vouchers run across pages. Table headers repeat.
- Each printed line shows rupees and paise in separate columns.
- The total strip shows the currency total and the amount in words as `Rs ... Only`.
- The voucher keeps its outer frame when printed.
- The sheet keeps the four signature boxes.
- Printed vouchers omit the Project row when no project is set.

## System explanations

- [Daily activity entries](explanations/activity-daily-entries.md)
- [Activity normalization](explanations/ACTIVITY_NORMALIZATION.md)
- [SmartOffice attendance pipeline](explanations/SMARTOFFICE_ATTENDANCE_PIPELINE.md)
- [Role-based access control (RBAC)](explanations/RBAC_PERMISSIONS_SYSTEM.md)
- [Ticket system](explanations/TICKET_SYSTEM.md)
- [Super-admin setup](explanations/SUPER_ADMIN_SETUP.md)
- [Live monitoring open-source research](explanations/LIVE_MONITORING_OPEN_SOURCE_RESEARCH.md)
- [Development testing speed research and retrospective](explanations/DEVELOPMENT_TESTING_SPEED_RESEARCH.md)
- [Next.js testing and CI case study](explanations/NEXTJS_TESTING_CASE_STUDY.md)
- [Twenty-style testing architecture adoption](explanations/TWENTY_TESTING_ADOPTION.md)

## Decisions and terminology

[The glossary](../GLOSSARY.md) defines domain terms.
Architecture decision records (ADRs) explain accepted choices and their tradeoffs.
Read the relevant record before changing its behavior.

| Area                       | Decision records                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payroll                    | [Salary profiles](adr/0001-payroll-salary-profile-canonical.md), [employee hub pay lists](adr/0030-employee-hub-merges-pay-lists.md), [run locking and routes](adr/0008-payroll-run-lock-and-route-tree.md), [slip snapshots](adr/0009-payroll-slip-figures-are-the-snapshot.md), [logged-hours pay basis](adr/0010-hours-logged-pay-basis.md) (historical formula; amended 2026-12-13 for explicit monthly/hourly pricing, statutory amounts, tax evidence and paid corrections), [agreed pay bases](adr/0039-payroll-uses-agreed-pay-bases.md) and [Frappe calculation on Accent data](adr/0040-frappe-payroll-calculation-on-accent-data.md) (both as amended 2026-12-13, #503) |
| Contract and deputation    | [Separate deputation billing, receipts and payouts](adr/0041-separate-deputation-billing-receipts-and-payouts.md) (accepted design; not implemented)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Attendance and leave       | [Leave overlaps](adr/0002-leave-overlaps-client-computed-report.md), [weekly off](adr/0004-unified-weekly-off-rule.md), [sandwich leave](adr/0005-sandwich-leave-warn-then-deduct.md), [payable overtime](adr/0006-payable-ot-gate-coexists-with-timesheet.md), [device punches](adr/0007-device-punches-override-stored-times.md), [two Punch Span implementations](adr/0015-two-punch-span-implementations.md), [presence silence from activity evidence](adr/0033-presence-silence-counted-from-activity-evidence.md)                                                                                                                                                           |
| Reporting                  | [Employee Utilization](adr/0003-employee-utilization-formula-and-source.md), [Project Employee Cost](adr/0016-project-employee-cost-from-recorded-payroll.md), [Incurred cost and commitments](adr/0017-project-incurred-cost-and-commitments-are-separate.md)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Security                   | [Session validation](adr/0011-session-validation-in-proxy-and-handlers.md), [rich-text trust boundary](adr/0012-rich-text-trust-boundary.md), [rate limits](adr/0013-rate-limit-identity-and-store.md), [public endpoint allowlist](adr/0014-unauthenticated-endpoint-allowlist.md), [admin shell permission gate](adr/0022-admin-shell-permission-gate.md)                                                                                                                                                                                                                                                                                                                        |
| Leads                      | [Legacy Lead review and the canonical Proposal](adr/0031-legacy-lead-review-and-canonical-proposal.md), [the Lead activity log and the conversion handoff](adr/0032-lead-activity-log-and-conversion-handoff.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Projects                   | [Membership, shared lead policy, and explicit project scopes](adr/0034-project-membership-lead-policy-and-explicit-scopes.md) — implemented in issue #410.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Proposal pricing           | [Reviewed cost assumptions and confidentiality](adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md) — agreed design boundaries; not implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Salary agreement revisions | [Dated revisions and unused-entry corrections](adr/0036-effective-dated-salary-revisions.md) — implemented in #434.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Project time logging: [Recorded Work Periods](adr/0038-timesheets-use-recorded-work-periods.md) is accepted and implemented in current source.

## Audit records and change history

These records preserve findings at the time of review. Check their dates and status notes.
Verify a finding against current code before treating it as open or resolved.

- [Security audit](SECURITY_AUDIT.md)
- [Poor-practices audit](todo/archive/POOR_PRACTICES_AUDIT.md)
- [Security remediation plan](todo/archive/SECURITY_REMEDIATION_PLAN.md)
- [Live monitoring presence](todo/archive/LIVE_MONITORING_PRESENCE.md)
- [Resource page decoupling](todo/archive/RESOURCE_PAGE_DECOUPLING.md)
- [DDL and soft-delete audit](explanations/DDL_AND_SOFT_DELETE_AUDIT.md)
- [Responsive audit](explanations/RESPONSIVE_AUDIT.md)
- [Changes summary](explanations/CHANGES_SUMMARY.md)
- [E2E harness removal](explanations/E2E_HARNESS_REMOVAL.md)
- [Claude Code verification practices in Accent](explanations/CLAUDE_VERIFICATION_ALIGNMENT.md)
- [Verification map: browser, property, and differential checks](agents/verification-map.md)

## Plans and follow-ups

These documents record proposals and follow-up work. A listed item does not prove implementation.
Use the [issue tracker workflow](agents/issue-tracker.md) to check current task status.

- **P0 — Highest priority:** [Route authorization lint and browser regression coverage](todo/p0/CI_ROUTE_AUTH_AND_E2E.md).
- **P1 — High priority:** [App health roadmap](todo/p1/APP_HEALTH_ROADMAP.md), [Engineering challenges](todo/p1/ENGINEERING_CHALLENGES.md), [Project Margin & Scope Radar](todo/p1/PROJECT_MARGIN_AND_SCOPE_RADAR.md), [Bid-to-Actual Profit Memory](todo/p1/BID_TO_ACTUAL_PROFIT_MEMORY.md), [Employee activities in one column](todo/p1/EMPLOYEE_ACTIVITIES_ONE_COLUMN.md), [Payroll speedup](todo/p1/PAYROLL_SPEEDUP.md), and [Project Activity usage restrictions](todo/p1/PROJECT_ACTIVITY_USAGE_RESTRICTIONS.md).
- **P2 — Planned follow-ups:** [13-Week Cash Forecast](todo/p2/13_WEEK_CASH_FORECAST.md), [Sales Escalation Queue](todo/p2/SALES_ESCALATION_QUEUE.md), [Attendance next steps](todo/p2/ATTENDANCE_NEXT_STEPS.md), [Next.js 16 upgrade follow-ups](todo/p2/NEXT16_UPGRADE_FOLLOWUPS.md), [Oxlint and Vite+ evaluation](todo/p2/OXLINT_AND_VITE_PLUS.md), and [Account switching](todo/p2/ACCOUNT_SWITCHING.md).
- [Monthly company and project expenditure design](app/reports/project-expenditure-design.md)
- [Monthly company and project expenditure specification](app/reports/project-expenditure-spec.md) — [implementation issue #304](https://github.com/tzevk/accent/issues/304)
- [Salary Profiles workspace design](app/payroll/salary-profiles-design.md) — implemented in #434; PR #454 open for review.
- [Salary Profiles implementation specification](app/payroll/salary-profiles-spec.md) — [issue #434](https://github.com/tzevk/accent/issues/434), implemented on `integration/434-salary-profiles`; PR #454 open for review.
- [Salary system recovery plan](app/payroll/salary-system-recovery-plan.md) — proposed mixed-pay model, verified recovery findings, and standalone HR/payroll evaluation.
- [Lead Audit and Performance report design](app/reports/lead-audit-design.md) — approved design; implemented in issue #398.
- [Lead Audit and Performance report specification](app/reports/lead-audit-spec.md) — implemented in issue #398 (PR #407).
- [Project permissions design](app/projects/permissions-design.md) — implemented in issue #410.

## Contributor workflows

- [Coding standards](../CODING_STANDARDS.md) — task-triggered implementation, security, data, and testing rules.
- [Local database operations](agents/local-database.md) — local MariaDB and disposable leads integration setup.
- [Domain documentation](agents/domain.md)
- [GitHub issue tracker](agents/issue-tracker.md)
- [Triage labels](agents/triage-labels.md)

## Reference assets

`extras/` holds supporting spreadsheets, images, and attendance data.
Treat these files as reference material, not current application rules.
Local `notes.md` files are gitignored scratch records; published guides do not depend on them.

## Maintenance

- Keep each operational rule in one guide. Link to it from other documents.
- Verify routes, source paths, and commands against the repository before changing claims.
- Keep audit evidence and decision history distinct from current operating instructions.
- Record temporary feature visibility in the affected guide, with a date and change reference.
- Update this index when a published guide is added or moved.
