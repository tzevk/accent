# src/app/admin

**Scope:** the server-gated admin shell and the client workspaces for company money, payroll, logs, live monitoring, tickets, todos, and Project Lead policy. API handlers live under `src/app/api/admin/`; shared UI lives under `src/components/`.

Admin is an assembly area, not the authority for money or permissions.
Pages call admin APIs, and those APIs authorize each request.
A page may hide controls, but hiding a control is not a boundary.

## Entry points

| Area                                   | Guide                                           |
| -------------------------------------- | ----------------------------------------------- |
| Cash vouchers and printing             | [cash-voucher/](cash-voucher/README.md)         |
| Client sale invoices                   | [invoice/](invoice/README.md)                   |
| Client and vendor quotations           | [quotation/](quotation/README.md)               |
| Legacy purchase-order registers        | [purchase-order/](purchase-order/README.md)     |
| Supplier invoices and recognition      | [purchase-invoice/](purchase-invoice/README.md) |
| Cost accruals and replacement invoices | [cost-accrual/](cost-accrual/README.md)         |
| Other-expense register and review      | [other-expenses/](other-expenses/README.md)     |
| Payroll run, rates, profiles, slips    | [payroll/](payroll/README.md)                   |
| Ticket management and its backup       | [tickets/](tickets/README.md)                   |
| Canonical orders and legacy review     | [orders/](orders/README.md)                     |

Single-file routes:

| File                                                                                                  | Current responsibility                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [layout.tsx](../../../../../src/app/admin/layout.tsx)                                                 | Server admission for every `/admin/*` route; forces dynamic rendering because it reads cookies. Admits super admins, role code `admin`, and four permission exceptions: `other_expenses:read`, `projects:update`, `payroll:read`, `admin_audit_logs:read`. Redirects unauthenticated users to `/signin` and others to `/user/dashboard`. |
| [dashboard/page.jsx](../../../../../src/app/admin/dashboard/page.jsx)                                 | Super-admin dashboard. `/api/admin/dashboard-summary` supplies month/week KPIs, utilization, trend, projects, and sales (ADR-0028). Follow-ups and the projects table use separate reads. Other users redirect to `/user/dashboard`, even when the shell admits them.                                                                    |
| [accounts/page.jsx](../../../../../src/app/admin/accounts/page.jsx)                                   | Read-only transaction register from `/api/admin/accounts`; type filter, client-side search, pagination, receipt download.                                                                                                                                                                                                                |
| [expenses/page.tsx](../../../../../src/app/admin/expenses/page.tsx)                                   | Direct-expense CRUD through `ResourceFormModal`. Edit disables and strips versioned financial fields because the PUT route refuses them; create still sends them.                                                                                                                                                                        |
| [petty-cash-expenses/page.tsx](../../../../../src/app/admin/petty-cash-expenses/page.tsx)             | Funding/spending ledger. Funding rows are locked; recognized rows are locked; spending uses versioned commands. Requires `petty_cash_expenses:update` to record and `:approve` to recognize/reject/cancel, with super-admin override.                                                                                                    |
| [payment-entry/page.tsx](../../../../../src/app/admin/payment-entry/page.tsx)                         | "Payment Received from client" register. Invoice autofill, TDS/GST/net calculation, receipt PDF via POST.                                                                                                                                                                                                                                |
| [payment-issue/page.tsx](../../../../../src/app/admin/payment-issue/page.tsx)                         | "Payment Issued to client" register. Payee and invoice searchable selects; net is amount minus deduction; bank comes from master data.                                                                                                                                                                                                   |
| [outgoing-purchase-order/page.tsx](../../../../../src/app/admin/outgoing-purchase-order/page.tsx)     | Legacy outgoing client PO register, separate from canonical orders. Adds inline, downloads by `window.open`, soft-deletes.                                                                                                                                                                                                               |
| [material-requisition/page.jsx](../../../../../src/app/admin/material-requisition/page.jsx)           | Requisition list and print. Print fetches HTML, injects an auto-print script, opens it as a blob, and revokes the URL after 60 seconds.                                                                                                                                                                                                  |
| [material-requisition/new/page.jsx](../../../../../src/app/admin/material-requisition/new/page.jsx)   | Paper-form-style requisition capture with line items and sign-off fields; posts `line_items` as supplied.                                                                                                                                                                                                                                |
| [activity-logs/page.jsx](../../../../../src/app/admin/activity-logs/page.jsx)                         | Activity and user work-log tabs with their own filters and pagination. The tab bar links to `/admin/audit-logs` only for super admins, `users:read`, or `admin_audit_logs:read`.                                                                                                                                                         |
| [audit-logs/page.tsx](../../../../../src/app/admin/audit-logs/page.tsx)                               | Multi-source audit log table from `GET /api/audit-logs`, using the shared labels and response contract in `src/lib/audit-log.ts`.                                                                                                                                                                                                        |
| [live-monitoring/page.jsx](../../../../../src/app/admin/live-monitoring/page.jsx)                     | User-status grid from `/api/user-status`, refreshed every 10 seconds by default. Cards link to the detail route and to activity logs.                                                                                                                                                                                                    |
| [live-monitoring/user/[id]/page.jsx](../../../../../src/app/admin/live-monitoring/user/[id]/page.jsx) | Wraps the ordinary user dashboard for an admin-chosen user; no second `<main>` landmark.                                                                                                                                                                                                                                                 |
| [productivity/page.jsx](../../../../../src/app/admin/productivity/page.jsx)                           | Screen-time charts. Fetches `/api/work-summary` but discards the response; only `/api/screen-time` feeds the charts.                                                                                                                                                                                                                     |
| [project-lead-policy/page.tsx](../../../../../src/app/admin/project-lead-policy/page.tsx)             | Edits the one shared Project Lead section policy (`hidden`, `view`, `edit`) through `GET`/`PUT /api/admin/project-lead-policy`.                                                                                                                                                                                                          |
| [todos/page.jsx](../../../../../src/app/admin/todos/page.jsx)                                         | Read-only cross-user todo register from `/api/admin/todos`; search is client-side.                                                                                                                                                                                                                                                       |

Historical tracked file: [tickets/page.jsx.backup](../../../../../src/app/admin/tickets/page.jsx.backup).
It is not a route. See the [ticket guide](tickets/README.md) before copying any of it.

## Existing proof

[salary-profiles/admin-shell-access.test.tsx](../../../../../src/app/admin/payroll/salary-profiles/admin-shell-access.test.tsx)
proves shell admission for `payroll:read` and the existing exceptions. It does not prove page rendering, command behavior, or PDF output.

Audit log proof lives in [src/app/api/audit-logs/route.test.ts](../../../../../src/app/api/audit-logs/route.test.ts) and [src/app/admin/audit-logs/page.test.tsx](../../../../../src/app/admin/audit-logs/page.test.tsx).
API tests and shared-library suites carry most financial proof; see the linked API guides.

## Boundaries and decisions

- The layout gate is deliberately broader than most pages. The comment states the APIs stay the real boundary; [ADR-0022](../../../../adr/0022-admin-shell-permission-gate.md) records why. The [Salary Profiles test](../../../../../src/app/admin/payroll/salary-profiles/admin-shell-access.test.tsx) proves the `payroll:read` exception.
- Client-side role checks vary. Activity logs and live monitoring check `is_super_admin` or `role.code === 'admin'`; productivity checks `user.role !== 'Admin'`; orders has no page gate. Treat these as page affordances, not authorization.
- Financial registers follow the versioned command model in [the admin API boundary](../api/admin/README.md). Register edits refuse command-owned fields; recognition/cancel/reject travel through command routes with `expected_version`.
- Money arithmetic uses `src/lib/money`, never raw floating-point sums. Display formatting uses `src/lib/format`.
- A blank amount often means unknown, not zero. This is explicit in other-expenses and cost-accrual capture paths.

## Log and monitoring pages

- Activity logs has two tabs: activity and user work logs. Each tab owns its filters and pagination. The page polls `/api/user-status` every 30 seconds, accepts `?user_id=`, and shows a selected user's work summary from `/api/users/{id}/activities`. The tab bar's `Audit Logs` link opens `/admin/audit-logs` only for super admins, `users:read`, or `admin_audit_logs:read`.
- Audit logs is a separate route (`audit-logs/page.tsx`) with one table from `GET /api/audit-logs`, covering access permission changes, payroll changes, and server-recorded business activity and sign-ins through the shared contract in `src/lib/audit-log.ts`.
- Live monitoring sorts online, idle, and offline users and refreshes every 10 seconds by default. The detail route feeds `/api/user-status?user_id=` into the ordinary `UserDashboard` rather than duplicating its widgets.
- Productivity charts read `/api/screen-time`; the `/api/work-summary` request is made but its result is not stored. Charts therefore reflect screen-time data only.
- Todos is a read-only admin view. The API admits a super admin, an admin role key, or the literal username `admin`; do not infer that every viewer is a super admin.

## Financial register notes

- Petty cash separates funding, spending, and recognized cost. Funding rows are locked, recognized spending is locked from edit/delete, and commands carry `financial_version`. Read [petty-cash API](../api/admin/petty-cash-expenses/README.md) before changing its status or recognition controls.
- Payment entry (client receipts) computes net as amount + GST + TDS. Payment issue (client payments) computes net as amount − deduction. Both autofill from invoice data, but they use different endpoint families and different formulas.
- Project Lead policy is one shared policy for every project. The page only edits section levels; enforcement belongs to the project routes and `src/lib/project-rights/lead-policy`.

## Printing and downloads

Several patterns coexist, and each has a reason in its file:

| Pattern                                   | Used by                                                                   | Constraint                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Fetch PDF as a blob, then download        | Invoice list, quotation list/edit/view, purchase receipt, payroll exports | Checks `content-type`; reports the server message instead of opening a blank tab |
| Native same-origin link with `print=true` | Cash-voucher list                                                         | Browser navigation keeps cookies, keyboard behavior, and new-tab behavior        |
| Inject `window.print()` into fetched HTML | Material requisition list                                                 | Built because printing a document-written iframe produced a blank page in Chrome |
| `window.open`                             | Purchase orders and outgoing POs                                          | Legacy; popups can be blocked, so do not copy this as the preferred pattern      |

## Workarounds and traps

- The material-requisition list links to `[id]` and `[id]/edit` routes that are not present under `src/app/admin/material-requisition/`. Those links currently dead-end.
- `/admin/quotation/new/edit?source=quotations` is an alias: the `[id]` segment equals `new`, and the edit page treats that literal as create mode.
- `quotation-outgoing/page.tsx` is titled "Quotation (Incoming)" and handles vendor quotations through `/api/admin/outgoing-quotations`. The route name and the business direction disagree.
- Sale-invoice create and edit hard-code the same company tax constants but show different signatories (`Santosh Dinkar Mestry` in create, `Varsha Vasant Mestry` in edit). A single source of truth for the document identity does not exist.
- Several pages redirect to `/dashboard` while the admin layout redirects to `/user/dashboard`. Confirm the current user-dashboard route before normalizing redirects.
- `purchase-order/page.jsx` renders the Total Tax figure outside its value container; the card loses the large-number styling. Do not read that markup as the intended layout.

## Related context

- [Admin API handlers](../api/admin/README.md) own request authorization and financial command semantics.
- [Component map](../../components/README.md) covers `ResourceFormModal`, `DocumentUpload`, `SearchableSelect`, `Navbar`, and payroll documents.
- [Library map](../../lib/README.md) covers money, invoice validation, quotation totals, payroll figures, and sanitization.
- [Coding standards](../../../../../CODING_STANDARDS.md) own implementation and verification rules; [ADRs](../../../../adr/) own accepted financial decisions.
