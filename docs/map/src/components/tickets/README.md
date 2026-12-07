# src/components/tickets

**Scope:** super-admin ticket department routing configuration.

## Entry points

| File                                                                                               | Role                                                                                                                            |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [TicketDepartmentSettings.tsx](../../../../../src/components/tickets/TicketDepartmentSettings.tsx) | Lists departments, flags those that cannot receive tickets, opens the shared resource modal, and enables/disables a department. |

## Boundaries and decisions

- The component returns `null` unless `isSuperAdmin` is true. The system Administrator role alone does not qualify.
- Data comes from `GET /api/ticket-departments?all=true`. This query key is `['ticket-departments', 'configuration']` because the payload includes the role options; the admin page uses a different leaf for its catalog filter.
- A department can receive tickets only when it is active, mapped to a role, and has at least one eligible handler. `blockedReasons` names those conditions in fix order.
- `role_name === null` with a stored `role_id` means the mapped role is inactive. The edit form drops the stale id and asks for an active role. Enabling/disabling also sends `role_id: null` in that case, because resending the inactive id fails the server's active-role check.
- The modal uses the shared `ResourceFormModal` with a local Zod schema. `transformSubmit` trims the name, converts the role to a number or null, and sends `is_active` as a boolean.
- Any save or toggle invalidates both `['ticket-departments']` and `['tickets']`, since ticket rows carry routing metadata.

## Workarounds and traps

- `blockedReasons` is presentation only. The API remains responsible for refusing an invalid department choice.
- The toggle sends the unchanged name along with the new `is_active`; it is a full `PUT`, not a patch.
- `editingInactiveRole` is separate state from the modal row because the hint text must explain a removed role even before the field renders.
- The table shows "Mapped role is inactive", "Not configured", and "None" as distinct amber states. Do not collapse them into one empty message.
- `TableEmpty` hardcodes a `colSpan` of 100 in [ui/table.jsx](../../../../../src/components/ui/table.jsx); the number of department columns does not need to match.

## Related context

- Shared form layer: [admin/ResourceFormModal](../../../../../src/components/admin/ResourceFormModal.tsx).
- Department contract: [src/lib/tickets/departments.ts](../../../../../src/lib/tickets/departments.ts).
- Parent page: [src/app/admin/tickets/page.jsx](../../../../../src/app/admin/tickets/page.jsx).
- [Components root](../README.md).
