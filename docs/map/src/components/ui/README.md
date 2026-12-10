# src/components/ui

**Scope:** local UI primitives: buttons, fields, modal, table, menu, popover, sheet, sidebar, tooltip, accordion, skeleton, searchable select, and the WebGL gradient.

These are project-local implementations or wrappers, not one upstream design system. Some use Base UI, some Radix, and some are plain React.

## Entry points

| File                                                                                                                                                                                                          | Role                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [button.jsx](../../../../../src/components/ui/button.jsx), [button.d.ts](../../../../../src/components/ui/button.d.ts)                                                                                        | Button with variants and sizes; the `.d.ts` declares the TypeScript surface.                           |
| [form-fields.jsx](../../../../../src/components/ui/form-fields.jsx), [form-fields.d.ts](../../../../../src/components/ui/form-fields.d.ts)                                                                    | Lightweight `Input`, `Textarea`, `Select`, `Label`, `FieldHint`, and `FieldGroup`.                     |
| [input.tsx](../../../../../src/components/ui/input.tsx)                                                                                                                                                       | Base UI input used by newer primitives such as the sidebar.                                            |
| [modal.jsx](../../../../../src/components/ui/modal.jsx), [modal.d.ts](../../../../../src/components/ui/modal.d.ts)                                                                                            | Portal dialog with focus trap, Escape/backdrop dismissal, and optional footer.                         |
| [table.jsx](../../../../../src/components/ui/table.jsx), [table.d.ts](../../../../../src/components/ui/table.d.ts)                                                                                            | Table shell, header/body/footer, cells, caption, and empty row.                                        |
| [searchable-select.jsx](../../../../../src/components/ui/searchable-select.jsx)                                                                                                                               | Portal dropdown with a search field; options are supplied by the caller.                               |
| [sidebar.tsx](../../../../../src/components/ui/sidebar.tsx)                                                                                                                                                   | Full collapsible sidebar system with cookie state, hover expansion, mobile sheet, menus, and submenus. |
| [tooltip.tsx](../../../../../src/components/ui/tooltip.tsx)                                                                                                                                                   | Base UI tooltip that links trigger and content through a generated description id.                     |
| [dropdown-menu.tsx](../../../../../src/components/ui/dropdown-menu.tsx), [navigation-menu.tsx](../../../../../src/components/ui/navigation-menu.tsx), [sheet.tsx](../../../../../src/components/ui/sheet.tsx) | Base UI menu, navigation flyout, and sheet wrappers.                                                   |
| [popover.tsx](../../../../../src/components/ui/popover.tsx)                                                                                                                                                   | Radix popover wrapper; used by the work-period time picker.                                            |
| [accordion.tsx](../../../../../src/components/ui/accordion.tsx), [separator.tsx](../../../../../src/components/ui/separator.tsx), [skeleton.tsx](../../../../../src/components/ui/skeleton.tsx)               | Small Base UI/plain primitives used by navigation and loading surfaces.                                |
| [animated-gradient.tsx](../../../../../src/components/ui/animated-gradient.tsx)                                                                                                                               | WebGL2 animated gradient with presets and a custom config.                                             |
| [animated-gradient-utils/webgl-error-boundary.tsx](../../../../../src/components/ui/animated-gradient-utils/webgl-error-boundary.tsx)                                                                         | Error boundary and static fallback for the gradient.                                                   |

## Boundaries and decisions

- `Modal` portals to `document.body`. The comment records why: an ancestor with `backdrop-filter` or `transform` becomes the containing block for `position: fixed` and would freeze the dialog off-screen.
- `Modal` reads `onClose` and `dismissible` through refs so the open/close effect depends only on `open`. A parent typing inside a controlled field must not re-run focus setup.
- `Modal` traps Tab only at the first and last focusable element. It sets body overflow while open and restores focus to the trigger on close.
- `SidebarProvider` is the state authority: expanded/collapsed state, mobile sheet state, cookie persistence (`sidebar_state`, seven days), and the Ctrl/Cmd+B shortcut. `expandOnHover` expands only for mouse pointers on desktop, and `SidebarTrigger` becomes a pin.
- The sidebar persists in a cookie, not localStorage. This component writes the cookie; any server-side read belongs to the layout that owns it.
- `Tooltip` generates one id per root and sets it as the trigger's `aria-describedby` and the popup's id. This makes the tooltip content the accessible description.
- `AnimatedGradient` uses a WebGL2 canvas and a fragment shader. Presets are Aurora, Oceanic, Amber, Toxic, and Ghost; a custom config exposes every shader parameter.
- Under `prefers-reduced-motion: reduce`, the gradient renders one static frame, skips the animation loop, and re-renders one frame on resize.
- If WebGL2, shader compilation, program linking, or setup throws, the component replaces itself with the static purple fallback. `WebGLErrorBoundary` covers render-time failures.
- `SearchableSelect` portals its list to avoid clipping by table containers. It recalculates fixed coordinates on scroll and resize.

## Workarounds and traps

- `button.jsx` accepts runtime variants `default`, `outline`, `danger`, and `ghost`, and sizes `sm`, `md`, `icon`. The declaration advertises `destructive` and `lg` instead. Runtime fallbacks make `destructive` look like the default variant and `lg` like `md`. Reconcile both files before relying on those names.
- `TableEmpty` ignores its declared `colSpan` prop and always renders `colSpan={100}`. Wide tables are fine; narrow tables with borders and explicit column groups can still reveal the mismatch.
- Two input layers coexist: `form-fields.jsx` owns the business-form controls, while `input.tsx` is the newer Base UI primitive. Import from the layer the surrounding component already uses.
- `Modal` ignores `dismissible` for the header close button. Backdrop and Escape are blocked when false; the X still closes. Pages that need a fully blocking modal must hide or replace that control.
- `Modal`'s focus trap does not include a sentinel or cover focus escaping via assistive technology. It is a lightweight trap, not a full dialog library.
- `SearchableSelect` has no Arrow/Home/End keyboard navigation and no `aria-expanded` or `role="listbox"`. Its trigger is a button and its options are buttons. Adding keyboard behavior is a real change, not a styling tweak.
- `SearchableSelect` recalculates coordinates only on scroll and resize. A layout shift from an animation or an ancestor transform can leave the portal detached until one of those events fires.
- `sidebar.tsx` state is expressed through data attributes on nested elements (`data-slot`, `data-sidebar`, `data-state`, `data-collapsible`). Styling and tests depend on those hooks.
- `SidebarMenuButton` with a `tooltip` wraps the button in a tooltip trigger. Passing a custom `render` link changes the rendered element; keep the tooltip shape valid.
- `AnimatedGradient` requires a positioned parent and a non-zero container size. A zero-height container gives a zero-size canvas.
- `hexToRgba` accepts `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, `hsl()`, and `hsla()`. Other CSS colour syntaxes fall back to black.
- `navigation-menu.tsx` and `dropdown-menu.tsx` rely on Base UI positioner CSS variables. Do not replace them with plain absolutely positioned divs without preserving the variables.

## Related context

- Local shell consumer: [Sidebar](../../../../../src/components/Sidebar.jsx), [Navbar](../../../../../src/components/Navbar.jsx), and [watermelon-ui/navigation-2.tsx](../../../../../src/components/watermelon-ui/navigation-2.tsx).
- Design tokens and utilities: [src/lib/cn.js](../../../../../src/lib/cn.js); global theme styles under [src/app/globals.css](../../../../../src/app/globals.css).
- Presentation and client rules: [formatting and presentation](../../../../../CODING_STANDARDS.md#formatting-and-presentation) and [client data and forms](../../../../../CODING_STANDARDS.md#client-data-and-forms).
- [Components root](../README.md).
