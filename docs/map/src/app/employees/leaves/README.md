# src/app/employees/leaves

**Scope:** the HR-facing leave review page and the admin leave allowances page. The employee-facing leave surface is [src/app/user/leaves](../../user/README.md); the shared application component is `src/components/LeaveApplications.tsx`.

## Purpose

Review team leave applications: approve, reject with a required reason, or revoke an approval.

## Entry points

| File                                                            | Role                                                                                                            |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [page.tsx](../../../../../../src/app/employees/leaves/page.tsx) | Guarded review table, status tabs, date filters, approval preview, rejection and revocation modals, pagination. |

## Boundaries and decisions

- [allowances/page.tsx](../../../../../../src/app/employees/leaves/allowances/page.tsx) requires `leaves:update`. It sets the yearly Paid Leave default and each Employee's Paid and Earned totals through `/api/leaves/allowances`.
- `canReview` needs both `leaves:approve` and `leaves:read`. A user without both sees a plain denial message; the page does not use `AccessGuard`.
- The list query uses `GET /api/leaves` with `scope: 'team'`, `limit: 50`, optional status/date range, and `order: 'reviewed'` for approved/rejected tabs. `has_more` drives Next.
- Approval first calls `GET /api/leaves/preview` with the application dates and half-day flag. The preview supplies working days, Sandwich dates, and the total deduction.
- The approval button stays disabled until every Sandwich date is acknowledged. Sandwiches add to the working-day count; the preview text states both figures.
- Reject sends `expected_status: 'pending'` and requires non-empty notes. Revoke sends `expected_status: 'approved'` and returns the request to pending.
- A `409 sandwich_acknowledgment_required` response replaces the preview with the server's updated proposal and requires a fresh acknowledgement. Other `409`s close the modal, toast the server message, and refresh the list.
- Success invalidates both `admin-leaves` and `leaves`, so the employee view and review queue converge.

## Workarounds and traps

- The approval preview is race-guarded with a request id; a late response from a previous row must not populate the current modal.
- `isLeavePreview` validates the response shape before rendering. An invalid preview is an error, not an empty preview.
- The applied paid/unpaid day totals under the Days column may be absent on older rows; the component renders nothing rather than zero.
- The filters are client state that becomes query parameters; changing a filter resets to page 1.
- There is no test file in this folder. Existing behavior proof is in the API tests and the shared component's tests.

## Related context

- [Employees](../README.md), [user leaves](../../user/README.md), [API boundary](../../api/README.md).
- [ADR-0002](../../../../../../docs/adr/0002-leave-overlaps-client-computed-report.md), [ADR-0005](../../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md).
