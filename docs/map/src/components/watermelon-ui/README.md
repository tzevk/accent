# src/components/watermelon-ui

**Scope:** the responsive header navigation adapted from Watermelon UI and wired to Accent's menus.

## Entry points

| File                                                                             | Role                                                                                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [navigation-2.tsx](../../../../../src/components/watermelon-ui/navigation-2.tsx) | Fixed header with primary links, HR, Reports and Admin flyouts, theme toggle, notification bell, mobile sheet, tasks toggle, and sign-out. |

## Boundaries and decisions

- This component does not decide visibility. [Navbar.jsx](../../../../../src/components/Navbar.jsx) filters primary items, HR groups, report items, admin groups, and mobile page items through `useSessionRBAC`, then passes the results as props.
- Desktop navigation uses the local Base UI navigation menu. Reports open as a single list; HR and Admin open as three-column group grids through the shared `DesktopGroupedMenu`. Sort/order decisions belong to `Navbar`'s config.
- Below the `64rem` breakpoint, the same props feed a right-side sheet. HR, Reports and Admin become accordions (HR and Admin share `MobileGroupedMenu` rendering); the mobile page list, Tasks, and broad-admin-only links sit below.
- `pathMatches` treats a path as active when it equals the href path or is a child of it. Query strings are stripped from the href before comparison. In grouped menus only the longest matching href is current, so a nested route lights its own entry rather than an ancestor sibling; hrefs differing only by query (the two salary-profile streams) both light. A top-level HR/Reports/Admin trigger is current only when one of its own entries matches, so `/admin/payroll` lights HR rather than Admin and a moved HR report lights HR rather than Reports.
- HR carries the People entries (Employees, Leave Requests), the four HR reports, and the Payroll group that previously lived in the mobile Pages list, the Reports menu, and the Admin menu respectively; `Navbar` still drops empty groups and this component guards on a non-empty group list, so no empty HR, Reports, or Admin menu renders. The sidebar keeps its own Employees/Leave Requests quick access and the mobile Pages list keeps the master links.
- The mobile sheet's open state is tied to the current pathname. A desktop media-query change closes it. This prevents a sheet left open from one route appearing on another.
- The mobile Tasks control and the sidebar share `todoPanelOpen` in localStorage and the `toggleTodoPanel` custom event. The flag is read after mount to avoid SSR access.
- Sign-out uses `logout()` from [src/lib/logout.ts](../../../../../src/lib/logout.ts) and reports a failure toast; it does not clear local state itself.
- `showBroadAdminControls` adds Holiday Master, Account Head Master, and Manage Tickets to the mobile page list. They are not part of the primary navigation array.

## Workarounds and traps

- `Navbar` hides itself on `/signin`; this header is not rendered there. Do not add a second sign-in check here unless the shell changes.
- The mobile-sheet trigger uses the shared `Button` with `render` through the Sheet trigger. Changing the button variant or size can affect the sheet trigger's layout.
- Admin and HR flyout width is fixed at 860px with a viewport max. Long group names truncate rather than widen the menu.
- The desktop menu and mobile sheet render the same links through different components. A new item needs a prop from `Navbar`; it does not belong only in this file.
- The theme toggle keeps the circular reveal only for pointer clicks (`event.detail > 0`); keyboard activation swaps instantly. That behavior lives in `ThemeToggle`, not here.
- `NotificationsBell` is mounted here and independently decides whether to render or poll. The header does not gate it by role.
- Pathname matching uses `startsWith` after the exact check. A route such as `/reporting` would not match `/reports` only because the comparison uses `'/reports/'` as the child prefix; keep the slash. Top-level trigger state derives from the menu's own items, not a section prefix, so moving an item between menus moves its trigger state with it.

## Related context

- Menu filtering and RBAC: [Navbar.jsx](../../../../../src/components/Navbar.jsx), [useSessionRBAC](../../../../../src/utils/client-rbac.js).
- Shell primitives: [ui/navigation-menu.tsx](../../../../../src/components/ui/navigation-menu.tsx), [ui/sheet.tsx](../../../../../src/components/ui/sheet.tsx), [ui/accordion.tsx](../../../../../src/components/ui/accordion.tsx), [ui/sidebar.tsx](../../../../../src/components/ui/sidebar.tsx).
- Root layout: [src/app/layout.jsx](../../../../../src/app/layout.jsx).
- [Components root](../README.md).
