# Frontend

## Formatting and presentation

**Trigger: formatting values or changing UI styles.**

- Use `formatCurrency`, `formatNumber`, `formatDate`, `formatDateTime`, `formatDateInput`, `formatDateNumeric`, `formatDateTimeNumeric`, and `formatMonth` from `src/lib/format.js`. They use `en-IN` conventions.
- Formatting helpers return `"—"` for null or NaN, except `formatDateInput`, which returns `''` for falsy or invalid input.
- Use `cn()` from `src/lib/cn.js` to combine conditional classes.
- Use the existing palette and status conventions. The sidebar uses `var(--sidebar-bg)`; primary buttons use `bg-[#64126D]` and `hover:bg-[#52105a]`; accents include `#7F2487` and `#86288F`. For app surfaces and text that must follow the theme, use the semantic roles (`bg-background`, `bg-card`, `bg-popover`, `text-foreground`, `text-muted-foreground`, `border-border`, `text-primary`) instead of hardcoded light hexes. The brand values above remain the light-theme source for brand and interaction marks.
- Check the canonical badge map in `src/components/EmployeeHub.tsx` before adding status colors. Individual pages may intentionally vary.
- `src/app/globals.css` sets form field text to the theme foreground role on `input`, `textarea`, and `select` — black in the established light theme, and the theme's light foreground in dark; do not override it with a hardcoded gray or black text color.
- The root layout wraps every page in `.content-with-sidebar`, which already reserves the 64px band for the fixed navigation bar. Do not render a second `Sidebar` or a nested `.content-with-sidebar` in a page, and do not add an 80–96px top offset. Start page content with `pt-6` — the 24px offset used by the Projects and Leads pages — so the title sits directly under the navigation bar.

## Client data and forms

**Trigger: fetching client data or building admin forms.**

- Use TanStack Query with shared provider settings (`staleTime: 30s`, `retry: 1`, `refetchOnWindowFocus: false`).
- Use `apiGet`, `apiPost`, `apiPut`, or `apiDelete` from `src/lib/api-client.js` for API requests; these wrap `apiSend`.
- Use `ResourceFormModal.tsx` for admin resource forms. It uses TanStack Form, manual Zod `safeParse`, and `apiPost`/`apiPut`.
