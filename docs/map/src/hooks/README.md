# src/hooks/

**Scope:** reusable client hooks for activity and presence, employee data, salary data, mobile layout, and spell check, plus their colocated tests.

These hooks orchestrate browser state and HTTP calls. They do not authorize API access; route handlers own that boundary.

## File map

| File                                                                                         | Current role                                                                                                                                        | Main caller                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`useActivityTracker.js`](../../../../src/hooks/useActivityTracker.js)                       | Batches activity, sends heartbeats, accumulates active and idle time, and emits the authenticated-entry event.                                      | [`ActivityTracker.jsx`](../../../../src/components/ActivityTracker.jsx)                                                                                                                         |
| [`useIdleMonitor.js`](../../../../src/hooks/useIdleMonitor.js)                               | Continuous and cumulative idle seconds for the employee dashboard, with idle and resume events.                                                     | [`user-dashboard.jsx`](../../../../src/app/dashboard/user-dashboard.jsx)                                                                                                                        |
| [`useActivityLogReminder.ts`](../../../../src/hooks/useActivityLogReminder.ts)               | Two-hour warning and two-hour snooze when no activity has been logged.                                                                              | Same dashboard                                                                                                                                                                                  |
| [`useEmployeeDirectory.ts`](../../../../src/hooks/useEmployeeDirectory.ts)                   | Employee list, full directory, filters, sidebar search, and delete.                                                                                 | [`EmployeeHub.tsx`](../../../../src/components/EmployeeHub.tsx)                                                                                                                                 |
| [`useEmployeeForm.ts`](../../../../src/hooks/useEmployeeForm.ts)                             | Employee create/edit, options, attendance, autosave, and photo upload.                                                                              | Same hub; types used by [`EmployeeEditor.tsx`](../../../../src/components/employees/EmployeeEditor.tsx)                                                                                         |
| [`useSalaryProfiles.ts`](../../../../src/hooks/useSalaryProfiles.ts)                         | Salary directory, timeline, and commands, preserving server refusal details.                                                                        | [`SalaryProfileList.tsx`](../../../../src/components/salary-profiles/SalaryProfileList.tsx) and [`SalaryProfileEditor.tsx`](../../../../src/components/salary-profiles/SalaryProfileEditor.tsx) |
| [`usePayrollPreview.js`](../../../../src/hooks/usePayrollPreview.js)                         | Memoized payroll preview with CTC and daily-hours guards.                                                                                           | Only [`salary-ctc.test.ts`](../../../../src/lib/salary-ctc.test.ts) in the inspected tree                                                                                                       |
| [`usePayrollAgreements.ts`](../../../../src/hooks/usePayrollAgreements.ts)                   | Reviewed Payroll Agreements read and copy/review commands via `apiGet`/`apiPost`.                                                                   | [`PayrollAgreementsPanel.tsx`](../../../../src/components/salary-profiles/PayrollAgreementsPanel.tsx)                                                                                           |
| [`useStatutoryPayrollEvidence.ts`](../../../../src/hooks/useStatutoryPayrollEvidence.ts)     | Statutory company/eligibility/opening reads (explicit company key, fiscal year, check month) and reviewed-evidence commands via `apiGet`/`apiPost`. | [`StatutoryPayrollEvidencePanel.tsx`](../../../../src/components/salary-profiles/StatutoryPayrollEvidencePanel.tsx)                                                                             |
| [`usePayrollCalculationSettings.ts`](../../../../src/hooks/usePayrollCalculationSettings.ts) | Global payroll calculation-settings list and record command via `apiGet`/`apiPost`; no client id/version/actor.                                     | [`PayrollCalculationSettingsPanel.tsx`](../../../../src/components/payroll/PayrollCalculationSettingsPanel.tsx)                                                                                 |
| [`use-mobile.ts`](../../../../src/hooks/use-mobile.ts)                                       | `matchMedia` breakpoint hook exported as `useIsMobile`.                                                                                             | [`ui/sidebar.tsx`](../../../../src/components/ui/sidebar.tsx)                                                                                                                                   |
| [`useSpellCheck.js`](../../../../src/hooks/useSpellCheck.js)                                 | Enables spell check on text controls, including controls added later.                                                                               | [`src/app/layout.jsx`](../../../../src/app/layout.jsx)                                                                                                                                          |

The colocated tests are [`useActivityLogReminder.test.tsx`](../../../../src/hooks/useActivityLogReminder.test.tsx) and [`useActivityTracker.test.tsx`](../../../../src/hooks/useActivityTracker.test.tsx).

## Activity and presence

`useActivityTracker` reads `user.id` from [`SessionContext`](../context/README.md). It listens for user input, runs heartbeat, idle-check, and batch-flush timers, and caps each elapsed-time increment so a background-tab timer gap is not charged wholesale to one state. A successful initial "Session started" post dispatches `app-access-recorded`.

`ActivityTracker` owns app-wide page-view detection because App Router navigation does not fire `popstate`. The same component owns the separate `pagehide` Work Session close beacon; that beacon is not in the hook.

`useIdleMonitor` is a second, dashboard-only tracker. Its current threshold is one minute and its source text still says "30+ minutes"; treat the constant as current and the text as stale. It posts `idle_monitor` events when idle starts and when activity resumes. `dismiss()` hides the notice but never resets the idle clock.

`useActivityTracker` and `useIdleMonitor` include `userId` in their payloads, but `/api/activity-logs/track-activity` ignores it and writes for the session user from `getCurrentUser`. The client value is not the authorization boundary.

`useActivityLogReminder` stores a record per user and local day in `localStorage`. It merges memory, stored state, and the server's latest timestamp from today. Mouse and keyboard activity do not defer it; a matching saved activity, a changed server baseline, or the snooze moves it. Storage failures fall back to memory.

### Event contracts

| Event                 | Dispatched by                                                                                                         | Detail                | Listener                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------- |
| `app-access-recorded` | `useActivityTracker` after the initial entry is acknowledged                                                          | `{ userId }`          | Dashboard, which refreshes attendance               |
| `activity-log-saved`  | [`ProjectActivityAssignments.jsx`](../../../../src/components/ProjectActivityAssignments.jsx) after a successful save | `{ userId, savedAt }` | `useActivityLogReminder`, which resets its baseline |

## Employee, salary, and preview data

`useEmployeeDirectory` uses TanStack Query and [`apiGet`](../../../../src/lib/api-client.js). It runs a filtered list query plus a separate full-directory query for sidebar search. Employees sort by the numeric suffix of `employee_id`; rows without one go last. `setFilter` resets the page, and delete invalidates every `['employees']` query.

`useEmployeeForm` sends create and update requests after removing link fields (`username`, `user_id`, `linked_user_id`, `linked_username`, `linked_user_status`). It also queries attendance when an employee is selected and uploads a base64 photo. The hook caps photos at 15 MB; the server accepts up to 20 MB, requires `projects:update`, and rasterizes the image. `profileLocked` blocks save and autosave but not upload; autosave applies only to an existing employee.

`useSalaryProfiles` uses raw `fetch` rather than `apiGet` so a refusal keeps its HTTP status, `code`, and `details` in `SalaryProfileRequestError`. The directory, timeline, and command queries follow the payroll routes; a successful command invalidates every `['salary-profiles']` query. The hook adds no permission of its own; those routes enforce payroll read and write rights.

`usePayrollPreview` returns `null` when no profile exists, CTC does not resolve, or a present daily-hours value is invalid. It never substitutes a fabricated gross. No application component imports it; the salary CTC test is its only consumer.

`usePayrollAgreements` follows the standard `apiGet`/`apiPost` path. A successful copy or review invalidates only `['payroll-agreements', employeeId]`. The agreements route enforces payroll read/update rights.

`useStatutoryPayrollEvidence` follows the same path for statutory evidence. Empty company-key, fiscal-year, and month inputs are omitted from the query, so only eligibility loads until the operator loads those scopes. A successful command invalidates `['payroll-statutory-evidence', employeeId]`. The statutory-evidence route enforces payroll read/update rights and takes the actor from the session.

`usePayrollCalculationSettings` follows the same path for the global calculation-settings list. A successful record invalidates only `['payroll-calculation-settings']`. The route enforces `payroll:read` for the list and `payroll:update` for recording, and takes the actor from the session.

## UI utilities

`use-mobile.ts` exports `useIsMobile`, not `useMobile`. It matches the mobile breakpoint, returns false before its effect runs, and updates on media-query changes.

`useSpellCheck` sets `spellcheck` on text, email, search, and untyped inputs, textareas, and `contenteditable="true"` nodes. Its `MutationObserver` watches added nodes; it does not react to later attribute changes. `SpellCheckProvider` returns its children unchanged.

## Workarounds and traps

- The employee dashboard mounts `useIdleMonitor` while the app shell mounts `useActivityTracker`; both run on that page. They measure different spans and post different `resourceType` values to the same endpoint.
- `flushActivityBatch` removes queued events before sending. A failed POST drops that batch; it is not requeued. The `beforeunload` flush can also be cut off, so the `sendBeacon` heartbeat is the final signal.
- The activity reminder is client-local: it uses the browser clock, the local calendar day, and localStorage that is not shared across browsers.
- The photo limit is stricter on the client than on the server, and `usePayrollPreview` has tests but no production caller.
- The tracker test mocks `useSession` and `fetch`; the reminder test uses fake timers and storage. They prove hook behavior, not live API or permission behavior.

## Existing proof

- [`useActivityLogReminder.test.tsx`](../../../../src/hooks/useActivityLogReminder.test.tsx) covers threshold, snooze, remount persistence, server baselines, user isolation, and storage failure.
- [`useActivityTracker.test.tsx`](../../../../src/hooks/useActivityTracker.test.tsx) covers only the immediate entry request and its silent failure; intervals, batching, and page views are untested.
- [`salary-ctc.test.ts`](../../../../src/lib/salary-ctc.test.ts) exercises `usePayrollPreview` and the salary preview component.
- No colocated test was found for `useEmployeeDirectory`, `useEmployeeForm`, `useSalaryProfiles`, `use-mobile`, or `useSpellCheck`.

## Related context

- [Session context](../context/README.md)
- [Client data and forms](../../../../CODING_STANDARDS.md#client-data-and-forms)
- [ADR-0033](../../../../docs/adr/0033-presence-silence-counted-from-activity-evidence.md)
- [Glossary: Work Session](../../../../GLOSSARY.md)
- [API guide](../app/api/README.md)
