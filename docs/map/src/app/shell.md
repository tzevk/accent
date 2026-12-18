# src/app (root shell)

**Scope:** the root layout, the `/` redirector, the global 404, the global stylesheets, the two app icons, and the shared auth-route mechanics they depend on. It does not cover the page folders; start at [the app boundary](README.md) for those.

## Purpose

Every page route renders inside one shell: providers, the collapsible sidebar, a client-side auth fallback, activity tracking, the load-time auto-refresh guard, and the themed toaster. The shell also owns the light/dark theme contract and the global CSS that pages build on.

## Entry points

| File                                                             | Responsibility                                                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [layout.jsx](../../../../src/app/layout.jsx)                     | Root HTML document, fonts, providers, sidebar chrome, auth fallback, toaster.                         |
| [page.jsx](../../../../src/app/page.jsx)                         | Client redirect from `/` to `/signin` or `/dashboard` after the session settles.                      |
| [not-found.jsx](../../../../src/app/not-found.jsx)               | Standalone 404 with links to `/dashboard` and `/signin`; no Navbar or sidebar content.                |
| [globals.css](../../../../src/app/globals.css)                   | Tailwind import, palette import, shell layout utilities, motion, rich-text, and legacy-class helpers. |
| [theme-palette.css](../../../../src/app/theme-palette.css)       | Semantic light tokens, the single authored dark map, and the legacy Tailwind colour bridge.           |
| [theme-transition.css](../../../../src/app/theme-transition.css) | Circular theme reveal and the sign-in foreground-layer exception.                                     |
| [icon.png](../../../../src/app/icon.png)                         | 64×64 purple gradient app mark, served by Next at `/icon.png`.                                        |
| [favicon.ico](../../../../src/app/favicon.ico)                   | Purple `A` mark at 16, 32, 48, and 64 px.                                                             |

## Shell composition

- [layout.jsx](../../../../src/app/layout.jsx) sets inherited spell checking on the body and mounts `QueryProvider`, `SessionProvider`, `TooltipProvider`, and `SidebarProvider` (`defaultOpen={false}`, `expandOnHover`).
- The body renders `SkipToMainLink`, `Sidebar`, then `SidebarInset`: `AuthGate`, `ActivityTracker`, `AutoRefresh timeout={30000}`, and the page content in `.content-with-sidebar`. `Toaster` is themed through `--popover`, `--border`, `--primary`, and `--destructive`.
- The sidebar and Navbar hide themselves on `/signin`; the root layout still wraps that route. `.content-with-sidebar` reserves the 64 px fixed-header band.
- `AutoRefresh` is a slow-page guard, not a session refresh: it reloads the browser when the document has not reached `load` within 30 seconds, with a cancel panel in the last five seconds.
- `ActivityTracker` reports pathname changes and sends the work-session close beacon on `pagehide`. The dashboard no longer owns that beacon.

## Authentication and route flow

1. [proxy.ts](../../../../src/proxy.ts) is the admission gate. Its `config.matcher`, public-path allowlist, and exclusions are the authority; [runtime.md](../runtime.md) describes that admission boundary. Protected pages without a session redirect to `/signin`; protected API requests receive `401`. Do not restate the endpoint list in this guide.
2. [AuthGate.jsx](../../../../src/components/AuthGate.jsx) is the client fallback. It catches a stale cookie that `/api/session` rejects, any route the proxy matcher missed, and sends an authenticated visitor on `/signin` to `/dashboard`.
3. `/` uses `SessionContext` and redirects to `/signin` or `/dashboard`; the [dashboard guide](dashboard/README.md) describes the role split that follows.
4. [signin](signin/README.md) posts to `/api/login` and navigates directly to the role dashboard. [gate](gate/README.md) is a retained intermediate redirect with no current in-repo link. [logout](logout/README.md) revokes the session before a hard document replace.

## Theme ownership

- [layout.jsx](../../../../src/app/layout.jsx) injects `themeBootstrapScript` from [src/lib/theme.ts](../../../../src/lib/theme.ts) in `<head>`. The script is parser-blocking on purpose: it restores a stored `data-theme` override before first paint, avoiding a light-theme flash.
- [globals.css](../../../../src/app/globals.css) imports Tailwind and [theme-palette.css](../../../../src/app/theme-palette.css). `:root[data-theme='light'|'dark']` is an explicit override; with no attribute the document follows `prefers-color-scheme`. The `dark:` variant is screen-only, so print keeps the light identity.
- [theme-palette.css](../../../../src/app/theme-palette.css) defines the light roles once, the dark map once as `theme-dark-palette`, and a bridge for legacy Tailwind classes. Solid status fills keep separate dark values; ink ramps invert.
- [theme-transition.css](../../../../src/app/theme-transition.css) animates the new root snapshot as a circle from the pointer. On sign-in it captures only `[data-signin-theme-layer]`, leaving the live WebGL gradient painting underneath.
- [ThemeToggle.tsx](../../../../src/components/ThemeToggle.tsx) flips `light`/`dark`; `toggleTheme` removes the stored override when the choice matches the OS theme, restoring System mode. Keyboard activation (`detail === 0`) skips motion.

## Workarounds and traps

- [globals.css](../../../../src/app/globals.css) carries a directional View Transition block for `.nav-forward` / `.nav-back`, but no current source attaches `transitionTypes`; the lead-navigation animation is dormant CSS.
- The palette bridge uses `html [class~='…']` selectors to raise specificity without editing every page. New utilities that depend on the bridge need the same care.
- Hard-coded brand colours remain in [not-found.jsx](../../../../src/app/not-found.jsx) and parts of the sign-in card; they do not follow the theme tokens.
- `icon.png` and `favicon.ico` follow Next's file convention. Both are allowlisted in the proxy because they are requested outside an authenticated page navigation.
- `SkipToMainLink` renders only on `/user/dashboard` and `/admin/live-monitoring/user`; other pages own their landmarks and entry points.

## Related context

- [App boundary](README.md), [signin](signin/README.md), [gate](gate/README.md), [logout](logout/README.md), [dashboard](dashboard/README.md), [profile](profile/README.md).
- [Coding standards](../../../../CODING_STANDARDS.md), [documentation index](../../../../docs/README.md).
