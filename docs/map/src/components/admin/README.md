# src/components/admin

**Scope:** the shared resource form modal, its form-effect hooks, and the small page pagination control.

Admin master-data pages use this layer to render a consistent create/edit/view dialog over different APIs and Zod schemas.

## Entry points

| File                                                                                                                                         | Role                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ResourceFormModal.tsx](../../../../../src/components/admin/ResourceFormModal.tsx)                                                           | Schema-driven modal form. `mode` is create, edit, or view; `endpoint`, `defaultValues`, `zodSchema`, `formFields`, and optional `transformSubmit` define the resource. |
| [hooks/use-autofill.ts](../../../../../src/components/admin/hooks/use-autofill.ts)                                                           | Loads vendor, employee, and company lists and fills related fields when a name matches.                                                                                |
| [hooks/use-form-effects.ts](../../../../../src/components/admin/hooks/use-form-effects.ts)                                                   | Dependent-field clearing, computed numeric fields, and mode-aware derived fields.                                                                                      |
| [hooks/use-searchable-select.ts](../../../../../src/components/admin/hooks/use-searchable-select.ts)                                         | Loads endpoint-backed option lists, filters by a dependent value, and fills fields from the chosen item.                                                               |
| [Pagination.jsx](../../../../../src/components/admin/Pagination.jsx), [Pagination.d.ts](../../../../../src/components/admin/Pagination.d.ts) | Page summary and previous/next buttons; the declaration gives the public prop shape.                                                                                   |

## Boundaries and decisions

- `ResourceFormModal` uses `@tanstack/react-form`. It merges `defaultValues` with every non-null row value, so an edit starts from stored data while create keeps defaults.
- Submit sanitization is field-type aware: an empty-string date becomes `null`, an empty-string number becomes `0`, other empty strings stay `''`; a `null` date stays `null`, while other `null` values become `''`. The first Zod issue becomes an error toast.
- Edit saves to `${endpoint}/${row.id}` with `PUT`; create posts to `endpoint`. `onSaved` is the caller's refresh hook.
- The modal is deliberately non-dismissible. The submit button lives in the modal footer but targets the form by `form="resource-form"`.
- Autofill matches names case-insensitively and remembers each match. Company autofill checks existing form keys; vendor autofill writes its fixed vendor fields unconditionally. Employee autofill writes `employee_id`. The same name does not refill on every keystroke.
- Searchable selects fetch each unique endpoint once per modal, cache for five minutes, and filter options by `searchableDependency`. `searchableFillFields` copies item keys to form fields after selection.
- Dependent fields both hide and clear. Computed fields compare with a `0.001` tolerance; derived fields respect the allowed `modes` and compare as strings.
- `Pagination` renders only a record count when there is one page or none, and does not clamp an out-of-range `page`; callers own that state.

## Workarounds and traps

- Datalist ids are random per mount. That avoids collisions when two modals render, but tests cannot rely on a fixed id.
- The autofill subscriptions read the form store directly rather than React state. A field the operator clears is not repopulated until a matching name is typed again.
- `ResourceFormModal` renders the footer submit control through `form.Subscribe`; do not lift that button out of the subscription without preserving the pending state.
- Field visibility is computed twice: once in a `form.Subscribe` selector to trigger renders, and once inside the field loop. Keep both checks in sync.
- Passing an unsupported `type` falls through to a text input. Validate the field definitions in the consuming page.

## Related context

- Consumers: [TicketDepartmentSettings](../../../../../src/components/tickets/TicketDepartmentSettings.tsx) and admin pages under [src/app/admin](../../app/README.md), such as expenses, invoices, and quotations.
- Shared field primitives: [ui/form-fields.jsx](../../../../../src/components/ui/form-fields.jsx), [ui/searchable-select.jsx](../../../../../src/components/ui/searchable-select.jsx), [ui/modal.jsx](../../../../../src/components/ui/modal.jsx).
- Client data conventions: [Coding standards](../../../../../CODING_STANDARDS.md#client-data-and-forms).
- [Components root](../README.md).
