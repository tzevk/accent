# src/components/salary-profiles

**Scope:** the Salary Profiles directory, the employee agreement editor, timeline history, unsaved-navigation guard, URL helper, and the pure form model.

Route files under `src/app/admin/payroll/salary-profiles/` mount these components. This folder does not query salary data directly except through `useSalaryProfiles` inside the editor and list, `usePayrollAgreements` inside the Payroll Agreements panel, and `useStatutoryPayrollEvidence` inside the Statutory Payroll Evidence panel.

## Entry points

| File                                                                                                                           | Role                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SalaryProfileAccess.tsx](../../../../../src/components/salary-profiles/SalaryProfileAccess.tsx)                               | Page gate: requires `payroll:read` or super admin. Loading and denied states stay inline because the route layout owns the shell.                                           |
| [SalaryProfileList.tsx](../../../../../src/components/salary-profiles/SalaryProfileList.tsx)                                   | Directory with as-of date, search, pay-stream tabs, inactive opt-in, pagination, and agreed/Missing/Ambiguous states.                                                       |
| [SalaryProfileEditor.tsx](../../../../../src/components/salary-profiles/SalaryProfileEditor.tsx)                               | Per-employee timeline, read-only agreement terms, create/correct/revise/cancel flows, review step, conflict reload, and unsaved-leave handling.                             |
| [SalaryProfileHistory.tsx](../../../../../src/components/salary-profiles/SalaryProfileHistory.tsx)                             | Current/Scheduled/Previous/Cancelled groups, CTC provenance, agreed pay terms, blockers, and server-permitted actions.                                                                        |
| [SalaryProfileFields.tsx](../../../../../src/components/salary-profiles/SalaryProfileFields.tsx)                               | Controlled agreement field set: type, Pay Basis with its matching agreed amount, effective date/month, CTC, hours, times, overrides, leave/loan/advance, Contract terms, remarks.                                      |
| [salary-profile-form.ts](../../../../../src/components/salary-profiles/salary-profile-form.ts)                                 | Pure draft mapping, validation, command payloads, review rows, and display labels.                                                                                          |
| [salary-workspace-url.ts](../../../../../src/components/salary-profiles/salary-workspace-url.ts)                               | Parses and builds `/admin/payroll/salary-profiles[/:employeeId]` URLs with date, stream, and inactive filters.                                                              |
| [useUnsavedNavigationGuard.ts](../../../../../src/components/salary-profiles/useUnsavedNavigationGuard.ts)                     | Browser Back sentinel with Stay/Discard handling for a dirty draft.                                                                                                         |
| [SalaryProfilesWorkspace.test.tsx](../../../../../src/components/salary-profiles/SalaryProfilesWorkspace.test.tsx)             | Integration-style tests for the list and editor over a mocked HTTP boundary. There is no `SalaryProfilesWorkspace.tsx` in this folder.                                      |
| [PayrollAgreementsPanel.tsx](../../../../../src/components/salary-profiles/PayrollAgreementsPanel.tsx)                         | Reviewed Payroll Agreements for the open Employee: copy previous profiles as unreviewed, show recorded references, review/edit terms, record dated revisions.               |
| [PayrollAgreementsPanel.test.tsx](../../../../../src/components/salary-profiles/PayrollAgreementsPanel.test.tsx)               | Panel list, copy, review-payload, and read-only behavior over a mocked HTTP boundary.                                                                                       |
| [StatutoryPayrollEvidencePanel.tsx](../../../../../src/components/salary-profiles/StatutoryPayrollEvidencePanel.tsx)           | Statutory evidence for the open Employee: explicit company-key/fiscal-year/check-month load, builder blockers, and eligibility, opening-figure, and company-settings forms. |
| [StatutoryPayrollEvidencePanel.test.tsx](../../../../../src/components/salary-profiles/StatutoryPayrollEvidencePanel.test.tsx) | Panel read-back, readiness blockers, command payloads (blank opening = null), and read-only behavior over a mocked HTTP boundary.                                           |

## Boundaries and decisions

- Salary Type, never Employee Type, decides the pay stream. The list and editor state this repeatedly; the server's directory row is authoritative.
- `SalaryProfileAccess` is independent of the admin shell. The shell may admit a payroll-only user; this gate still requires `payroll:read`, and every API call is authorized again on the server.
- `SalaryProfileList` receives `date`, `stream`, and `includeInactive` from the route through props. Search and pagination are local; filter changes call `onFiltersChange` so the URL owner can update.
- Pagination is keyed to the current filter criteria. A filter change starts at page 1 immediately, even before a new response arrives, so an old row set cannot linger under a new tab.
- `SalaryProfileEditor` keeps the draft separate from query data. A refetch never resets edited values. `expected_timeline_version` is captured when editing starts.
- Corrections, revisions, and initial creation are distinct operations. Revisions start at a month boundary; corrections keep the agreement id; creation may use the verified employment start only when no salary or payroll history exists.
- The command always carries the operation, expected version, monthly CTC, and standard daily hours. Every other field is sent only when changed. An explicit clear of a stored optional term sends `null`; an untouched term is omitted. Overrides are compared per key, and `is_manual_override` follows whether any override remains.
- An empty monthly CTC is missing and fails validation; `0` is a valid CTC. Never coerce blank to zero in the draft.
- The save flow always validates, shows a before/after review, then submits. A `409` keeps the draft and offers "Reload latest terms"; the reload merges untouched fields from the server while preserving local edits.
- Cancel is a soft cancellation: it retains the scheduled agreement as Cancelled, requires a reason, and restores predecessor coverage.
- `useUnsavedNavigationGuard` tracks the sentinel by position, not by its state payload. Discard traverses past the sentinel and editor in one step; a deep link with no history falls back to the directory.
- `SalaryProfileHistory` trusts the server's `actions` array and additionally checks `permissions.can_update` / `can_delete`. Used agreements can block correction while still allowing revision; the blocker text says why.
- `PayrollAgreementsPanel` is the only write surface for pay terms (#501): previous Salary Profiles arrive as unreviewed copies with recorded references, and the form validates the shared terms schema before posting. Reviewed dates stay locked in the edit form; a dated revision starts a new agreement. Hourly terms also require the hourly wage component code beside the wage; pre-feature hourly agreements stay labelled Unreviewed with their wage and components prefilled so only the missing selection needs recording. Each component row records a calculation type (fixed amount or formula), the amount or a formula with restricted-parser help text, an optional condition with its help text, proration, a precision (0–6), and the five calculation flags as labelled checkboxes; saving always posts the full explicit rule set, and a failed validation shows a focused error summary whose entries link to the invalid fields (each field also carries `aria-invalid`, an inline error, and help/error `aria-describedby`). Stored terms read back with their formula, condition, precision, and active flags.
- `StatutoryPayrollEvidencePanel` sits beside it: the operator enters the company key, fiscal-year start, and check month explicitly (nothing is resolved or defaulted), reads back dated records and the builder's blockers for the month, and records eligibility, opening fragments, and company settings through the statutory-evidence route. Blank opening amounts assert nothing (`null`), never zero; reviewed dates and the opening fiscal year stay locked on edit. The readiness check runs without a configured income-tax stage and says so.

## Workarounds and traps

- `salary-profile-form.ts` treats date-only API strings as calendar dates. It parses a local date before formatting to avoid a timezone shift. Do not replace `displayDate` with `new Date(value)`.
- `draftFingerprint` sorts overrides. Dirty detection and merge behavior depend on that canonical order; unsorted insertion changes comparisons.
- `mergeReloadedDraft` merges overrides three ways: untouched local adopts server, locally changed keeps local, locally cleared stays cleared. Do not simplify to a shallow merge.
- `buildSalaryCommandInput` treats `create-initial` differently from correction/revise for every optional field. A new branch must add its field to both the draft keys and the command builder.
- `SalaryProfileFields` renders an unsupported stored Salary Type as an extra option rather than dropping it. The command still validates against supported types.
- Loan total is derived from EMI × months in the editor, using decimal money helpers; the field is read-only. Clearing either input clears the total.
- `effectiveKind` changes the effective input between date and month. A revision sends the first day of the chosen month; the review states the previous agreement ends the day before.
- The editor subscribes a capture-phase document click listener while dirty. It blocks same-origin link navigation and prompts; external links, downloads, modified clicks, and same-URL links pass through.
- The unsaved dialog is rendered inside the editor, not a portal. It traps only Escape (Stay) and restores focus; Tab is not trapped by this panel.
- `SalaryProfileList` shows "This page is past the end of the results" when a page is empty but the total is positive, and keeps Previous reachable. This is a deliberate regression guard.
- The test harness controls filters through a parent component, matching the route. It proves HTTP payloads and UI states, not that the real route persists filters to the URL.

## Existing proof

[SalaryProfilesWorkspace.test.tsx](../../../../../src/components/salary-profiles/SalaryProfilesWorkspace.test.tsx) covers list identity/stream/CTC states, date/stream requests, empty and failed pages, stale rows during filter changes, pagination recovery, history groups and actions, override payloads, explicit zero vs cleared override, stale-version reload merge, duplicate-submit blocking, revision dates, cancellation reason, reference-only legacy amounts, unknown-history blocking, first-agreement start date, Contract creation, and unsaved Back/Save behavior.

The suite mocks `next/navigation` and `fetch`; it does not prove server authorization or persistence. Recorded runs are not claimed here. See the [verification map](../../../../agents/verification-map.md).

## Related context

- Route files: [salary-profiles list](../../../../../src/app/admin/payroll/salary-profiles/page.tsx), [editor](../../../../../src/app/admin/payroll/salary-profiles/[employeeId]/page.tsx), [layout](../../../../../src/app/admin/payroll/salary-profiles/layout.tsx).
- Data hooks: [src/hooks/useSalaryProfiles.ts](../../../../../src/hooks/useSalaryProfiles.ts) and [src/hooks/usePayrollAgreements.ts](../../../../../src/hooks/usePayrollAgreements.ts); command types: [src/lib/salary-profile-commands/index.ts](../../../../../src/lib/salary-profile-commands/index.ts); directory read model: [src/lib/salary-profile-directory.ts](../../../../../src/lib/salary-profile-directory.ts); agreement terms: [src/lib/payroll-agreement.ts](../../../../../src/lib/payroll-agreement.ts).
- Decisions: [ADR-0001](../../../../adr/0001-payroll-salary-profile-canonical.md) and [ADR-0036](../../../../adr/0036-effective-dated-salary-revisions.md).
- [Components root](../README.md).
