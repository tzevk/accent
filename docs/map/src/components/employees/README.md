# src/components/employees

**Scope:** the employee editor's section components and the small read-only salary summary and export controls.

[EmployeeHub.tsx](../../../../../src/components/EmployeeHub.tsx) owns list mode and delegates add/edit/view mode to this folder.
Salary editing is not here; the Salary Profiles workspace owns it.

## Entry points

| File                                                                                                       | Role and props                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [EmployeeEditor.tsx](../../../../../src/components/employees/EmployeeEditor.tsx)                           | `mode`, `form` boundary, employee list, sidebar search, section callbacks, and workplaces. Renders the employee rail, section tabs, attendance panel, and save/navigation actions. |
| [EmployeeFields.tsx](../../../../../src/components/employees/EmployeeFields.tsx)                           | Controlled fields for `personal`, `contact`, `work`, `academic`, `govt`, `bank`, and attendance/exit sections.                                                                     |
| [EmployeeAvatar.tsx](../../../../../src/components/employees/EmployeeAvatar.tsx)                           | Next Image when `src` exists, otherwise initials.                                                                                                                                  |
| [InlineSalaryPanel.tsx](../../../../../src/components/employees/InlineSalaryPanel.tsx)                     | Read-only `SalaryProfileResolution` summary for one row. No write control.                                                                                                         |
| [SalaryStructureExportButton.tsx](../../../../../src/components/employees/SalaryStructureExportButton.tsx) | Downloads the all-user salary workbook and reports success/failure beside the button.                                                                                              |

## Boundaries and decisions

- The form boundary comes from `useEmployeeForm`. The editor does not own field state; it calls `updateField`, `saveEmployee`, `uploadPhoto`, and the attendance methods.
- `readOnly` is true in view mode or when `profileLocked` is set. Edit mode offers a Lock/Unlock control; a locked profile disables the fieldset and save button.
- The `Attendance & Exit` section renders `EmployeeFields` (biometric/device/attendance IDs, Exit Date, Exit Reason) above the monthly `AttendancePanel`, so existing employees can edit their exit date; Add mode shows the fields without the summary.
- Leaving any section in edit mode triggers `autoSaveEmployee`, including `Attendance & Exit`.
- `EmployeeFields` keeps master-data distinctions: Employee Type is only a directory category. The Salary Type of the covering agreement decides payroll or contract pay.
- `system_role_id` also writes `role` and `system_role_name`. Status writes `employment_status`. Present Address writes both `present_address` and `address`.
- The role and company selects retain an unknown stored value as an extra option instead of silently dropping it.
- The linked-user block reads employee data only. It shows a management link only when `canReadUsers` is true, and the link targets `/masters/users?account=<id>`.
- `InlineSalaryPanel` states ambiguous, unavailable, missing, invalid, and legacy-gross CTC cases explicitly. It never substitutes the current profile for a missing agreement.
- The export is a client download only. Permission is enforced by the API and by the hub's `payroll:read` gate.

## Workarounds and traps

- `EmployeeEditor` renders every field set inside one `fieldset`; read-only styling relies on that wrapper. A new section must keep its controls inside it.
- The attendance month input lives inside the Attendance panel and reloads through `form.attendanceSummaryMonth`; do not keep a second month state in this component.
- `EmployeeFields` uses repeated calls to `onChange` for a single user action (role, status, address). Batched state updates in the parent must tolerate the last write winning.
- The avatar uses `unoptimized`; uploaded URLs may be arbitrary storage paths, so do not assume Next image optimization is available.
- The salary summary's "Open salary workspace" link is passed in by the hub, not built here. Keep one link builder in `salary-profiles/salary-workspace-url.ts`.

## Related context

- Directory and form hooks: [useEmployeeDirectory](../../../../../src/hooks/useEmployeeDirectory.ts), [useEmployeeForm](../../../../../src/hooks/useEmployeeForm.ts), [employee-form](../../../../../src/utils/employee-form.ts).
- Salary resolution source: [salary-profile-directory](../../../../../src/lib/salary-profile-directory.ts).
- Employee hub decisions: [ADR-0030](../../../../adr/0030-employee-hub-merges-pay-lists.md) and [ADR-0036](../../../../adr/0036-effective-dated-salary-revisions.md).
- [Components root](../README.md).
