# src/app/user

**Scope:** the signed-in employee's own dashboard wrapper, leave management, payroll slips, and timesheet.

## Purpose

Give a non-admin employee a personal workspace without employee pickers or admin-only actions. Every page derives identity from the session.

## Entry points

| File                                                                 | Role                                                                                             |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [dashboard/page.jsx](../../../../../src/app/user/dashboard/page.jsx) | Loads the shared user dashboard with `ssr: false`; redirects super-admins to `/admin/dashboard`. |
| [leaves/page.tsx](../../../../../src/app/user/leaves/page.tsx)       | Renders `LeaveApplications` after a session check.                                               |
| [payslips/page.tsx](../../../../../src/app/user/payslips/page.tsx)   | Lists the caller's finalized monthly slips and downloads a PDF.                                  |
| [timesheet/page.tsx](../../../../../src/app/user/timesheet/page.tsx) | Read-only monthly timesheet using the report grid, plus monthly payroll submission.              |

## Boundaries and decisions

- None of these pages uses `AccessGuard`. The leaves, payslips, and timesheet pages redirect to `/signin` when the session is absent; the dashboard wrapper relies on the proxy and `AuthGate`. The proxy remains the primary gate.
- `/user/dashboard` imports `@/app/dashboard/user-dashboard` dynamically without server rendering, then passes the session user as `verifiedUser`. It never renders the dashboard for a super-admin.
- `/user/leaves` delegates the entire leave experience to [LeaveApplications.tsx](../../../../../src/components/LeaveApplications.tsx); the route adds only the back link and session state.
- `/user/payslips` reads `GET /api/me/payslips`. The endpoint scopes rows to the caller's linked Employee and withholds months whose Payroll Run is not finalized; the page does not filter months again.
- Slip download uses `myPayrollSlipPdfRequest` and `downloadFile`; the button reports a preparing state and a download error.
- `/user/timesheet` reads `GET /api/me/timesheet`, reuses `TimesheetGrid` from the admin report, and offers only the months the endpoint returns. A `?month=` that is not offered falls back to the current month. There is no export control and no employee picker.
- The same page submits the selected month with `POST /api/me/timesheet`. The button and the submitted state sit above the grid; the response's current version shows Payable Hours, version, and time. When no Project hours are recorded, the page says the submit will record a confirmed zero. A changed live total warns that the submitted version is stale. The page never sends an Employee id; the server derives it from the session.
- `data: null` from the timesheet endpoint means the account has no linked Employee; the page says so instead of rendering an empty grid.

## Workarounds and traps

- The session arrives after mount; the payslip and timesheet queries stay disabled until `!loading && authenticated`, avoiding an initial 401.
- `/user/timesheet` wraps the page in `Suspense` because the inner component reads `useSearchParams`.
- Month navigation follows the endpoint's newest-first month list: “Previous month” moves to the next array entry.
- `/user/payslips` formats month, currency, date, and payment status through shared helpers; do not re-implement those labels here.
- There is no test file in this folder for the route wrappers. The shared dashboard and leave components carry their own tests.

## Related context

- [Dashboard component](../dashboard/README.md), [employee leaves](../employees/leaves/README.md), [reports timesheet](../reports/README.md), [root shell](../shell.md).
