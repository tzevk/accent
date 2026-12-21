# src/app/projects/[id]/edit

**Scope:** the editable project workspace: its route shell, the monolithic form, tab rendering, and the spreadsheet import/export hooks. Tab implementations are covered in [tabs](tabs/README.md); workbook code is covered in [export](excel/export/README.md) and [import](excel/import/README.md).

## Purpose

Edit one project through the shared 19-tab registry. The page loads a section-aware rights payload, renders only readable work sections, and saves only the editable sections whose values changed.

## Entry points

- [page.jsx](../../../../../../../src/app/projects/%5Bid%5D/edit/page.jsx) is the route. It wraps the form in `Suspense` with `LoadingFallback`.
- [EditProjectForm.jsx](../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx) owns state, loading, tab visibility, section saves, imports, and exports. It is a client component with `@ts-nocheck` and about 4,900 lines.
- [tabs](tabs/README.md) contains the renderers.
- [excel/export](excel/export/README.md) and [excel/import](excel/import/README.md) contain the workbook code.

## Load and authority

The form calls `GET /api/projects/[id]/detail`. If the response succeeds but `rights.canOpen` is false, it stops with an explicit error. Otherwise it stores `rights` and the project row. External Team Member membership does not satisfy `canOpen` by itself, so external-only membership cannot open this workspace; internal managers edit their membership through the Project Team tab.

- `rights.editableSections` decides which work section accepts edits.
- `rights.readableSections` decides which work-section tabs render.
- `rights.financialAreas` decides which financial tabs render.
- `rights.canManageTeam` decides whether team mutation controls render.
- `rights.canClearFinalLead` short-circuits the client's last-lead replacement prompt; the team endpoint still enforces the rule.
- The legacy `can(PROJECTS, ...)` checks are only a fallback for payloads without rights. Do not add a new client-only gate when a server right exists.

Per-section editability is checked with `canEditSection(sectionId)`. The whole tab panel is wrapped in a disabled `fieldset` except the Project Team tab, whose mutations use the dedicated team endpoint.

`refreshSession()` runs on mount so later permission changes are reflected in tab visibility. The page also displays `Edit Project`, the project name, code, client, and status from the loaded row.

Project Team candidates come from the active users payload plus the live vendor list. The form carries `member_kind` and `vendor_name` onto vendor-linked accounts, excludes users already on the team through the shared `isUserInProjectTeam` account-identity/email matcher (never a member's internal Employee primary key), and offers an external candidate only when it has a vendor reference, vendor name, and no Employee link. Adding an external candidate builds `{ member_kind: 'external', user_id, vendor_id, vendor_name, employee_id: null, role: 'Team Member' }`; adding an internal user keeps the employee shape. The team endpoint replaces the client vendor snapshot with the live account/vendor values.

## Tab composition

The form starts from `PROJECT_TABS`, then adds legacy section metadata that is not used by the current `visibleTabs` filter. Visibility is:

- Super admin: every registry tab.
- Work-section tab: only when `rights.readableSections` contains its id.
- Financial tab: only when `isFinancialAreaAllowed(tab.id, rights.financialAreas)` is true.
- Other tabs: rendered.

In practice the registry has only work sections and the three financial tabs. The `adminOnly`, `userOnly`, `requiresUpdate`, `projectSectionKey`, and `adminOrActivities` markers on the augmented tab objects are dead annotations here. They do not change visibility.

Legacy tab ids resolve through `TAB_ALIASES`. The form also contains render branches for `activities`, `team`, `planning`, `documentation`, `meetings`, `commercial`, `procurement`, `construction`, `risk`, `closeout`, and `input_documents`; none of those ids is in `PROJECT_TABS`, so the branches cannot be reached by clicking or by the tab URL. `project_team_tab` resolves to `project_team` before the explicit team condition is evaluated.

`?tab=<id>` is a deliberate deep link (legacy ids resolve through `TAB_ALIASES`). A requested tab that is not yet visible waits for the server rights payload, then wins over the default when readable. Clicking a tab keeps the URL in sync with `window.history.replaceState`; `project_details` clears the `tab` parameter. The tab panel is wrapped in the single outer `<form>`, so panel components must not render their own `<form>` elements. The Project Manhours tab renders only `ProjectManhoursTab`; the separate Client Deployments, Deputation Billing, and Legacy Manhours Review panels are not mounted by the form.

## Section-scoped save

The page no longer submits the whole project form.

1. On load, `initialSectionsRef` stores `collectProjectSnapshot(project)`.
2. On save, the form builds a current snapshot from the flat form fields plus the local lists: team members, activities, planning activities, schedule (including its lock flag), documents, meetings, handover, manhours, software, query log, assumptions, and lessons learnt.
3. `diffSectionSaves(initial, current, rights.editableSections)` returns one payload per changed editable section.
4. Each payload is sent separately to `PUT /api/projects/[id]` as `{ section, values }`, after `prepareSectionValues` turns blank date and numeric inputs into `null`.
5. Successful sections update the snapshot. Failed sections remain different from the snapshot, so the next save retries them.

If no section changed, the page shows "No changes to save." If some sections fail, the alert reports how many saved and lists each failure. There is no transaction across sections.

`project_team` is a sub-resource section: its write definition has no project columns. Team changes are never sent through this save loop; external Team Member records use the dedicated team endpoint and its explicit member kind and vendor reference.

## Linked proposal overlay

After the project row is loaded, a linked `proposal_id` is fetched and its common fields overlay blanks on the project. Proposal activities overlay only when the project has no activities. This overlay happens after `initialSectionsRef` is captured, so proposal-filled values that differ from the stored project can be treated as changes on the first save. Review the changed sections before saving a newly linked project.

## Manhours rate resolution

`ProjectManhoursTab` is rendered with `employeesWithRates` produced here.

- The employee roster comes from `/api/employee-master/list?limit=2000` and is cached across date changes.
- Salary profiles come from `/api/payroll/salary-profile/batch?date=<project.start_date>&full=1` only when the actor has `payroll:read`. There is no date-less fallback.
- Monthly agreements use the batch entry's resolved `employer_cost` CTC over the agreement's standard days and hours. The default basis is 26 days × 8 hours only when both aliases are absent. An explicit invalid value leaves the rate blank.
- Hourly, daily, and custom agreements use their own rate fields.
- Attendance hours come from `/api/attendance?employee_id=<id>&year=<current calendar year>`; `P`, `HD`, and `OT` records count, in/out times are used when present, and half-days are halved. Results are cached per employee and year.
- Selecting a monthly employee replaces the row's `monthly_hours`; the values remain editable.

The full manhours shape and money rules are documented in [the Manhours note](../../../../../../app/projects/tabs/ProjectManhoursTab.md).

## Data normalization

The loader accepts several stored shapes:

- Manhours: annual rows; month-grouped `{ month, entries }` rows; or legacy flat rows kept under `legacy_data`. Saves always use annual rows.
- Schedule: an array or `{ locked, rows }`; week cells and dates are synchronized in the tab.
- Meetings: structured kickoff/internal lists, otherwise one record backfilled from the singular legacy fields.
- Input documents: `input_documents_list`, otherwise JSON or comma-separated `input_document`.
- Issued docs: `issued_for`/`issue_date` are normalized to `status`/`actual_date`.
- Proposal and project activity JSON fields are parsed defensively; malformed values become empty lists.

`init-data` supplies functions, users, software categories, and document master data. If users are absent it falls back to `/api/users?limit=500` only with `users:read`. Account heads for invoices come from `/api/account-masters?limit=500`.

## Spreadsheet I/O

The header exposes Import Excel, an export-section selector, Export Section, and Export Workbook.

- Import is disabled without project content edit. It reads the workbook, applies imported tab data to form state, and posts Discussion rows immediately. Other imported data is only staged until Update Project.
- Export buttons are not permission-disabled. The export payload includes whichever current tabs are loaded and fetches discussions separately. Treat export as visible to anyone who can open the edit page.
- The export section list is duplicated in `EditProjectForm.jsx` and `exportWorkbook.js`; keep the two lists aligned.

## Workarounds and traps

- External Team Member candidates need an active vendor-linked account and a live vendor name. Disabled accounts, accounts with an Employee link, and vendor accounts without a live Vendor are refused by the server with `EXTERNAL_MEMBER_NOT_ELIGIBLE`; External Team Members can never be `Project Lead` (`EXTERNAL_CANNOT_BE_LEAD`).
- `withVendorNames` fills the vendor display name from the init-data `vendors` list; fallback `/api/users` fetches must supply `vendor_name` on vendor-linked rows, otherwise those accounts are not offered as external candidates.
- The proposal overlay can generate first-save changes; it is not part of the initial snapshot.
- The tab strip uses `aria-pressed` buttons, not the ARIA tab pattern used by the view page.
- The form contains dead local-state helpers for month-grouped manhours (`generateMonthRange`, `addMonthSections`, `addManhourEntry`, and related state). The loader still supports the format; the creation UI does not call these helpers.
- The render tree retains many legacy/unreachable tab branches. Do not cite them as working entry points.
- `ProjectDetailsTab` document-master suggestion buttons call `setNewInputDocument` and then `addInputDocument` in the same event. The add function reads the previous state, so a suggestion may not be added. Enter or Add with the field already populated is the reliable path.
- The file ends with a dangling comment line; there is no component after it. Treat the file boundary as the form component plus that comment.
- `canViewQuotations`, `canViewPurchaseOrders`, and `canViewInvoices` are computed but unused. Visibility comes from the server financial areas, not these flags.
- `handleCancel` always returns to `/projects`, not the project view.
- The header calls `refreshSession()` on mount and whenever the function identity changes; this is a cache refresh, not a live permission subscription.

## Related context

- [Tab inventory and shared patterns](tabs/README.md).
- [View workspace](../README.md) for the read-only counterpart.
- [ADR-0034](../../../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md), ADR-0042, [project permissions design](../../../../../../app/projects/permissions-design.md), and [Manhours implementation note](../../../../../../app/projects/tabs/ProjectManhoursTab.md).
- [Project routes](../../README.md) and [repository map](../../../../../README.md).
