# External Team Members are vendor-linked User Accounts without Employee records

**Status: accepted.**

Vendor-linked User Accounts of external staff working at Accent need the same project activity and Work Period logging as Employees, plus project team assignment and a pullable Timesheet, without entering the Employee Master. We made the vendor-linked User Account the worker identity for project work: an **External Team Member** is a vendor-linked User Account explicitly included in a Project's team, and has no Employee record. Work Periods, Project Activity assignments, and the admin Timesheet Report accept either an Employee or an External Team Member.

## Rules

- An External Team Member is added to a Project Team from active vendor-linked User Accounts as Team Member, never Project Lead. The stored team record carries an explicit member kind and vendor reference; `employee_id` is not overloaded with a user id.
- Team membership gives activity participation only: the External Team Member can be assigned Project Activities and record, edit, and delete their own Work Periods and historical Daily Activity Entries while on the current team. Authorized Project editors can record and correct their Work Periods. They do not open the Project workspace or read its sections from team membership.
- Overlap, locking, backdated entry, and manager-scope rules match Employees, keyed to the External Team Member instead of an Employee.
- Their Timesheet is pulled from the admin Timesheet Report only; there is no self-service My Timesheet. It shows project Logged Hours only, derives worked days from days with Logged Hours, and has no attendance fallback, absent, or leave counts.
- External Team Member Logged Hours count as Project effort in project views, but never in Employee Utilization, Attendance, Payroll, client manhours billing, or Project cost.
- One Vendor row still holds at most one User Account. A company-level vendor-staff model is out of scope.

## Considered Options

- **Create Employee records with Employee Type = Deputation and a Deputation Company.** Rejected: the company does not want these people in the Employee Master. It also pulls them into Employee-keyed rosters and payroll surfaces they do not belong to.
- **Call them deputation employees.** Rejected: Accent already uses Deputation for an Employee's Client Deployment and Employee Type, which is a different relationship.
- **Let vendor accounts into the Project workspace as ordinary team members.** Rejected: external staff need activity and time logging, not access to project workspace sections or commercial data.
