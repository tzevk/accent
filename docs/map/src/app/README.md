# src/app/

**Scope:** route pages, layouts, global styles, icons, colocated helpers/tests, and API handlers.

Routes compose the application rather than defining a separate package per business area.
A route's folder can hold a full workspace or only a thin entry point into shared components.

## Entry points

| Path                                       | Context                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Root layout, styles, icons, and root pages | [Shell ownership](shell.md)                                                                            |
| `api/`                                     | [HTTP handler boundaries](api/README.md)                                                               |
| `admin/`                                   | [Finance, payroll, access, and administration workspaces](admin/README.md)                             |
| `projects/`                                | [Project lists, detail/edit tabs, planning, and exports](projects/README.md)                           |
| `reports/`                                 | [Report families and their evidence boundaries](reports/README.md)                                     |
| `masters/`                                 | [Shared resource maintenance pages](masters/README.md)                                                 |
| `leads/`                                   | [Lead work and conversion entry points](leads/README.md)                                               |
| `proposals/`                               | [Proposal workspaces](proposals/README.md)                                                             |
| `employees/`                               | [Employee hub and detail entry points](employees/README.md)                                            |
| `company/`                                 | [Company administration](company/README.md)                                                            |
| `dashboard/`                               | [Role-dependent dashboard composition](dashboard/README.md)                                            |
| `tickets/`                                 | [Support request workspaces](tickets/README.md)                                                        |
| `vendors/`                                 | [Vendor maintenance](vendors/README.md)                                                                |
| `user/`, `users/`, `profile/`              | [Self-service routes](user/README.md), [user entry](users/README.md), and [profile](profile/README.md) |
| `signin/`, `logout/`, `gate/`              | [Sign-in](signin/README.md), [logout](logout/README.md), and [access gate](gate/README.md)             |
| `work-logs/`                               | [Work-log route](work-logs/README.md)                                                                  |

## Boundaries and decisions

Read [root framework configuration](../../configuration.md) before changing redirects, headers, upload limits, or deployment-specific PDF behavior.
Read [shell context](shell.md) before changing page offsets, navigation providers, or theme behavior.
Handler authorization remains separate from [proxy admission](../runtime.md).

Detailed domain decisions belong to the linked feature guides and [decision records](../../../adr/).
Tracked old or backup pages are historical artifacts, not alternative entry points to restore.
Where a file has no special note, use this guide and its nearest feature guide, then inspect the source.
