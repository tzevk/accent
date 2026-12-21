# src/app/projects/[id]/edit/tabs

**Scope:** the project tabs that edit activities, the schedule, the project team, and monthly manhours. This guide covers both the canonical implementations and the unreachable legacy activity/team/planning renderers.

## Project Activity

[ProjectActivityTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectActivityTab.jsx) edits `project_activities_list`.

- It fetches `/api/activity-master` itself and uses that data for sub-activity suggestions.
- The Add Activities selector reads the parent's `functions` tree. Selection keys combine function and activity ids. Already-added activities are disabled, a discipline header can select all filtered children, and Add appends only the checked activity rows.
- Rows are grouped by `discipline` or `function_name`; activities without one are grouped as `Manual / Other`. Each assignment is a separate table row, and the activity/sub-activity cells span those rows.
- Team Members come only from `projectTeamMembers`, internal and External. The member picker excludes existing assignees; it does not offer the global user list. This matches the membership boundary: activity assignment must not silently add a team member.
- External members display as `External — name (vendor)`. The picker matches account identity by `id` or `user_id`, never only by the legacy `employee_id`.
- Per-assignment fields are `qty_assigned`, `start_date`, `due_date`, `status`, and `remarks`. Status values are `Not Started`, `In Progress`, `Completed`, and `On Hold`; an overdue, non-completed due date gets a red style.
- Ending edit calls `handleDoneEditing`. If the typed sub-activity is missing from the activity master, the tab posts it to `/api/activity-master/subactivities` and refreshes the master. This is a master-data write from the tab, not a project save.
- The tab shows a planned/actual hour summary from the parent callbacks and links each assignee to `/users/<id>/activity`.

When the section is editable, [EditProjectForm.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx) also renders `ProjectWorkPeriods` below this tab. That component is the work-period log with its own API and assignment modal; it lists internal and External Team Member assignments, labels external ones `External · vendor`, and omits `employeeId` on external manager writes while keeping the recorded worker on correction. It is not the same thing as the activity rows in this tab.

## Schedule

[ProjectScheduleTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectScheduleTab.jsx) edits `project_schedule_list`.

- Week columns are built from the project's start and end dates by `buildProjectWeeks`. Without a usable range, the tab shows the plain table fallback and asks for Project Start Date and Project End Date in Project Details.
- The Gantt grid has a legend. Marking a previously empty week applies the selected legend and fills a blank discipline from the legend label.
- Editing a week cell derives the row's start and end dates from the first and last marked week. Editing either date recomputes the marked weeks.
- The lock flag is stored with the schedule as `{ locked, rows }`. The lock button is available with project content edit; the Add Row control and every schedule field require schedule-section edit and an unlocked schedule.
- Rows also carry serial number, activity description, discipline, unit/quantity, time required, completion status, and remarks. Dat lists are populated from the explicit activities in the parent.

The parent auto-fills schedule rows once when the schedule is empty and project activities exist. It derives the row label from the activity/sub-activity, the earliest assignment start, the latest due date, summed quantity, and a completion status. Assigned activities produce `Ongoing`; all-complete assignments produce `Yes`. The auto-fill never overwrites a non-empty schedule.

## Project Team

[ProjectTeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.jsx) manages membership for internal Employees and External Team Members.

- Readers see the team and stored roles but no add, role-select, or remove controls. Managers get the Add Team Member search, a role select per member, and remove.
- Adding uses the available active users not already on the team: internal Employee accounts and active vendor-linked User Accounts with a live vendor reference/name. External candidates are labelled `External — name (vendor)`; internal candidates keep the name/email/department label.
- External members render with an `External` badge, vendor name, and `-` employee code. Their role select is fixed and disabled to `Team Member` (only that option, no `Project Lead` or other role); the server enforces the same rule.
- Team mutations go to `/api/projects/[id]/team` through the parent, sending `member_kind` and the vendor reference for external members. They never enter the Update Project section save.
- Removing or demoting the final Project Lead opens a replacement prompt unless `canClearFinalLead` permits clearing the lead. The prompt lists current internal team members except the target; External Team Members are excluded as replacements. The server validates the locked team; typed refusal errors appear in the prompt.
- Removing an External Team Member uses their account identity (`id` or `user_id`) and requires no lead authority; legacy vendor-linked records are normalized to external by the server. Adding an external candidate requires an active, non-deleted vendor-linked User Account with no Employee link and a live, non-deleted Vendor.

The test [ProjectTeamTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.test.tsx) pins the reader/manager difference, external badge/vendor display, external candidate labels, no lead option/replacement for external, and removal by account identity.

## Project Manhours

[ProjectManhoursTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.jsx) edits `project_manhours_list`.

- A row represents one team member or external team member. `employee_id` is the employee option id or `team:<member.id>` for someone without an employee profile.
- Rows from internal employees come from `employeesWithRates`, matched to `projectTeamMembers` by employee id, employee code, email, or name. External Team Members are excluded from employee matching and, with unmatched team members and vendor accounts, appear as manual rows with `rate: 0`, `salary_type: 'custom'`, and `is_external_team_member: true`.
- External rows resolve identity by `id`/`user_id` and display `External — name (vendor)`, with workplace `Vendor` and an explicit zero employee rate.
- Columns are Team Member, Salary Type, RT/HR (Employee), RT/HR (Company), April through March, Total Hrs, Employee Cost, Company Billing, P&L, and Actions.
- Month display order is fiscal-year April to March. Storage keys remain `jan` through `dec`; always map by key, never by column position.
- Total hours is the sum of the month values. Employee Cost is total hours times `rate_employee`; Company Billing is total hours times `rate_client`; P&L is billing minus employee cost. All arithmetic uses `@/lib/money`; display converts to a number only at the boundary.
- A stored employee rate of `0` is known and renders `₹0.00`. A blank or invalid rate renders `—`, and the employee-cost total is labelled `Partial`. The total excludes unknown rows rather than treating them as zero. This distinction is pinned by [ProjectManhoursTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.test.tsx).
- Selecting a monthly employee asks the parent to fetch attendance hours and replaces the month map with the fetched values. The row remains editable.
- External/manual rows default to an explicit 0 employee rate, so their zero cost is an explicit value, not the missing-rate disclosure. External Team Member rows are excluded from employee matching because they have no Employee record.

The parent owns rate resolution and attendance fetch. The full row shape, legacy normalization, and money rules are in [the Manhours implementation note](../../../../../../../app/projects/tabs/ProjectManhoursTab.md).

The Project Manhours tab renders only `ProjectManhoursTab` inside the edit form. [ClientDeploymentsPanel.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ClientDeploymentsPanel.tsx) and [LegacyManhoursReview.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/LegacyManhoursReview.tsx) remain unmounted modules. Payroll never reads `project_manhours_list` directly as deputation evidence: Deputation Pay prices only confirmed Client Deployment reports, and client billing rates are never read from this tab.

[DeputationBillingPanel.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DeputationBillingPanel.tsx) is not rendered in the Project Manhours tab or elsewhere in the edit form; the module remains for the separate billing workflow and tests.

## Unreachable legacy activity tabs

- [ActivitiesTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ActivitiesTab.jsx) is a master checkbox grid with searchable sub-activities. It mutates the same `projectActivities` state as the canonical editor, but no registry id selects it.
- [TeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/TeamTab.jsx) is an older activity-team table with required/actual hours, dates, manhours, and cost. Its id aliases to `project_team`, so it is not rendered; the canonical project team is [ProjectTeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.jsx). Its picker labels external members `External — name (vendor)` and is covered by [TeamTab.test.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/TeamTab.test.jsx).
- [PlanningTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/PlanningTab.jsx) is an activity-planning table. It is not in the registry. Its `planningActivities` state is included in the project-activity section snapshot, but no visible tab changes it.

## Traps

- The activity editor fetches the master itself while the parent already supplies `functions`. A master refresh can make the tab's sub-activity list newer than the parent tree.
- The activity selector adds only top-level activities. Sub-activities are added by editing the activity and typing a name; missing names are created in the master immediately.
- The schedule's locked flag is part of the schedule section. Losing section edit access prevents changing both cells and the lock through the fieldset.
- Manhours months are fiscal-year ordered for people, calendar-keyed for data. Do not reorder a saved object by column position.
- The legacy `TeamTab` computes totals with `parseFloat` in the parent; do not copy that arithmetic into a live path. Use `src/lib/money.ts`.
- The activity-tab summary counts assignments, not distinct team members; the footer's member count de-duplicates user ids separately.
- External Team Members are not Employees: they can only be Team Member, never Project Lead; they have no Employee row and no Employee match in Project Manhours. Detecting external from only `vendor_id`/`account_type` is legacy compatibility; explicit `member_kind: 'external'` wins.

## Related context

- [Tab inventory](README.md) and [documents/commercial tabs](documents-and-commercial.md).
- [Edit workspace](../README.md), [view workspace](../../README.md), and [project tab registry](../../../../../../../../src/lib/project-tabs.js).
- [Manhours implementation note](../../../../../../../app/projects/tabs/ProjectManhoursTab.md) and [ADR-0034](../../../../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md).
