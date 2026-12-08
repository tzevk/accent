# src/lib

**Scope:** shared domain rules and helpers under `src/lib`: pure calculators, browser utilities, formatting, payroll readers, Lead workflows, document renderers, and the subfolders that have their own guides. `company-expenditure/` and `project-rights/` are documented separately.

This folder mixes four kinds of module. Read the imports before reusing one.

- **Pure domain rules** have no database, framework, or clock reads. Examples: `money.ts`, `attendance-summary.ts`, `salary-profile-timeline.ts`, `lead-stage-transitions.ts`.
- **Client/browser helpers** touch DOM, storage, or fetch. Examples: `theme.ts`, `logout.ts`, `leave-display.ts`, `download.js`.
- **Server-bound readers** import mysql2, Node crypto, or puppeteer. Examples: `tickets/email-outbox.ts`, `salary-profile-store.ts`, `proposals/quotation-pdf.ts`.
- **Isomorphic helpers** run on both sides. `sanitize.js`, `format.js`, `escape-html.ts`, and `api-client.js` must stay free of server-only imports.

The `.js` files are current shared modules, not leftovers. Tests and imports resolve them through the `@/lib/*` alias. New code follows the TypeScript requirement in [coding standards](../../../../CODING_STANDARDS.md#new-files-and-implementation).

## Subfolders

| Folder                     | Guide                                                                 | Source concern                                                            |
| -------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `company-expenditure/`     | [Company expenditure](company-expenditure/README.md)                  | Cost recognition, commitments, cash, financial close, and reconciliation. |
| `project-rights/`          | [Project rights](project-rights/README.md)                            | Project membership, section permissions, scopes, and lead policy.         |
| `payroll-slip-salary/`     | [Payroll Slip salary context](payroll-slip-salary/README.md)          | Recorded/confirmed agreement provenance for slip readers.                 |
| `salary-profile-commands/` | [Salary command and read contract](salary-profile-commands/README.md) | Dated agreement writes, timeline read, and the contention surface.        |
| `proposals/`               | [Quotation documents](proposals/README.md)                            | Quotation schema, validation, totals, HTML, and PDF.                      |
| `tickets/`                 | [Ticket routing and email](tickets/README.md)                         | Department recipients, handler authorization, and the Resend outbox.      |

## Entry points by area

### Formatting, requests, and safety

| File                                                                                                                                                                                                                    | Responsibility                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [format.js](../../../../src/lib/format.js)                                                                                                                                                                              | en-IN currency, number, date, date-time, numeric date, and month formatting. Null/NaN render `—`; `formatDateInput` returns `''`.         |
| [money.ts](../../../../src/lib/money.ts) / [test](../../../../src/lib/money.test.ts) / [property test](../../../../src/lib/money.property.test.ts)                                                                      | Decimal arithmetic with precision 20 and half-up rounding. `R` maps falsy input to zero; `pctOf` defaults to 2 dp.                        |
| [api-client.js](../../../../src/lib/api-client.js) / [types](../../../../src/lib/api-client.d.ts) / [test](../../../../src/lib/api-client.test.ts)                                                                      | Fetch wrappers and `ApiError`. `apiGet` drops null, empty, and `'all'` parameters. Non-JSON error bodies never become `details`.          |
| [escape-html.ts](../../../../src/lib/escape-html.ts)                                                                                                                                                                    | Context-free HTML escaping for print, PDF, and export sinks.                                                                              |
| [html-allowlist.js](../../../../src/lib/html-allowlist.js), [sanitize.js](../../../../src/lib/sanitize.js), [sanitize-fields.ts](../../../../src/lib/sanitize-fields.ts) / [test](../../../../src/lib/sanitize.test.ts) | One rich-text allowlist for DOMPurify and `sanitize-html`. `sanitizeRichText` is the write path; `sanitizeHtml` is the render safety net. |
| [upload-validation.ts](../../../../src/lib/upload-validation.ts)                                                                                                                                                        | Byte sniffing for markup, a 20 MB cap, and a base64 request-size estimate. It does not trust MIME type or extension.                      |
| [pdf-browser-args.ts](../../../../src/lib/pdf-browser-args.ts), [pdf-request-guard.ts](../../../../src/lib/pdf-request-guard.ts)                                                                                        | Local Chromium flags and request interception that allows only local or loopback resources.                                               |
| [cn.js](../../../../src/lib/cn.js), [download.js](../../../../src/lib/download.js)                                                                                                                                      | Class merge and browser file download.                                                                                                    |

### Attendance, leave, and time

| File                                                                                                                                                                                 | Responsibility                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| [attendance-summary.ts](../../../../src/lib/attendance-summary.ts) / [test](../../../../src/lib/attendance-summary.test.ts)                                                          | Payable Day math: paid codes, half days, unpaid codes, worked hours, and Payable OT above the 2-hour gate.                              |
| [attendance-record-punches.ts](../../../../src/lib/attendance-record-punches.ts)                                                                                                     | Groups mapped punch rows into direction-gated employee-days and overlays them on attendance records.                                    |
| [punch.ts](../../../../src/lib/punch.ts) / [test](../../../../src/lib/punch.test.ts)                                                                                                 | Device punch directions, shared employee-day buckets, first-in/last-out, and payable overtime. Collapses retry taps within 120 seconds. |
| [time-present.ts](../../../../src/lib/time-present.ts) / [test](../../../../src/lib/time-present.test.ts)                                                                            | Direction-agnostic first-to-last presence, including the 12-hour cross-midnight merge. A lone punch is `null`, never zero.              |
| [logged-hours.ts](../../../../src/lib/logged-hours.ts) / [test](../../../../src/lib/logged-hours.test.ts)                                                                            | Tolerant parsing and monthly sums of `daily_entries`. Work Period projections are authoritative; totals are uncapped.                   |
| [logged-hours-source.ts](../../../../src/lib/logged-hours-source.ts) / [test](../../../../src/lib/logged-hours-source.test.ts)                                                       | Attribution: recorded assignment employee first, linked account employee second, never a name or email.                                 |
| [work-periods.ts](../../../../src/lib/work-periods.ts) / [test](../../../../src/lib/work-periods.test.ts)                                                                            | Asia/Kolkata calendar helpers, ISO week clipping, and daily attribution of a Work Period.                                               |
| [leave-classification.ts](../../../../src/lib/leave-classification.ts), [leave-display.ts](../../../../src/lib/leave-display.ts) / [test](../../../../src/lib/leave-display.test.ts) | Shared status kinds and leave fractions; recent-decision selection and a bounded per-user sessionStorage set.                           |
| [timesheet-cap.ts](../../../../src/lib/timesheet-cap.ts) / [test](../../../../src/lib/timesheet-cap.test.ts)                                                                         | Proportional per-day cap across projects, defaulting to 8 hours.                                                                        |
| [timesheet-submission.ts](../../../../src/lib/timesheet-submission.ts) / [test](../../../../src/lib/timesheet-submission.test.ts)                                                    | Monthly submission months, versions, strict evidence decode, frozen snapshots, and the payroll consumer types.                          |
| [project-work-reviews.ts](../../../../src/lib/project-work-reviews.ts) / [test](../../../../src/lib/project-work-reviews.test.ts)                                                    | Project Lead review months, versions, notes, and Project-scoped work evidence. Optional payroll evidence only.                          |
| [dashboard-summary.ts](../../../../src/lib/dashboard-summary.ts)                                                                                                                     | Types only for the admin dashboard contract. No runtime code.                                                                           |

### Payroll and salary

Salary readers build on dated agreements, not a newest-row lookup. The canonical profile is `employee_salary_profile`; `salary_structures` is a read-only fallback for an uncovered period. See [ADR-0001](../../../../docs/adr/0001-payroll-salary-profile-canonical.md), [ADR-0009](../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md), [ADR-0010](../../../../docs/adr/0010-hours-logged-pay-basis.md), and [ADR-0036](../../../../docs/adr/0036-effective-dated-salary-revisions.md).

| File                                                                                                                                                                   | Responsibility                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [salary-ctc.ts](../../../../src/lib/salary-ctc.ts) / [test](../../../../src/lib/salary-ctc.test.ts) / [property test](../../../../src/lib/salary-ctc.property.test.ts) | Presence-based monthly CTC resolver. Present `employer_cost` wins, including zero; an invalid value never falls through to legacy gross.           |
| [salary-profile-timeline.ts](../../../../src/lib/salary-profile-timeline.ts) / [test](../../../../src/lib/salary-profile-timeline.test.ts)                             | Date-only agreement selection, classification, and month anchors. No covering row means unavailable; two mean ambiguous.                           |
| [salary-profile-store.ts](../../../../src/lib/salary-profile-store.ts) / [test](../../../../src/lib/salary-profile-store.test.ts)                                      | Caller-owned transaction contracts for locks, versions, agreements, and durable payroll-use evidence. Use evidence is source-qualified.            |
| [salary-write-isolation.ts](../../../../src/lib/salary-write-isolation.ts) / [test](../../../../src/lib/salary-write-isolation.test.ts)                                | Per-transaction READ COMMITTED start for salary writes, removing REPEATABLE READ gap-lock deadlocks between independent Employees.                 |
| [salary-profile-directory.ts](../../../../src/lib/salary-profile-directory.ts) / [test](../../../../src/lib/salary-profile-directory.test.ts)                          | Payroll-authorized directory, batch, and resolve projections with batched reads and pagination.                                                    |
| [user-permission-editor.ts](../../../../src/lib/user-permission-editor.ts) / [test](../../../../src/lib/user-permission-editor.test.ts)                                | Merges editor changes into `permissions`/`field_permissions` without dropping unknown grants or data.                                              |
| [payroll-roster.ts](../../../../src/lib/payroll-roster.ts) / [test](../../../../src/lib/payroll-roster.test.ts)                                                        | Report roster switched by Employee Type, never Salary Type. Month mode uses employment windows and evidence.                                       |
| [payroll-cutover.ts](../../../../src/lib/payroll-cutover.ts) / [test](../../../../src/lib/payroll-cutover.test.ts)                                                     | The selected agreed-pay boundary, unused-month/financial-close validation, reviewer history, and the month's agreed-vs-legacy pricing rule (#486). |
| [payroll-run-roster.ts](../../../../src/lib/payroll-run-roster.ts) / [test](../../../../src/lib/payroll-run-roster.test.ts)                                            | Payroll month candidates, profile selection at the month anchor, cutover-aware terms, freeze blockers, and immutable roster snapshots.             |
| [payroll-slip-lines.ts](../../../../src/lib/payroll-slip-lines.ts) / [test](../../../../src/lib/payroll-slip-lines.test.ts)                                            | The editable earning/deduction component registry, amount validation, and one-line total recomputation for a draft slip (#493).                    |
| [payroll-slip-provenance.ts](../../../../src/lib/payroll-slip-provenance.ts) / [test](../../../../src/lib/payroll-slip-provenance.test.ts)                             | `priced_from` evidence and the pure stale comparison of an agreement, Timesheet version, employment window, and monthly proration (#493).          |
| [payroll-draft-review.ts](../../../../src/lib/payroll-draft-review.ts) / [test](../../../../src/lib/payroll-draft-review.test.ts)                                      | Draft read, per-month staleness, audited line edit, and in-place recalculation; never writes Timesheet, attendance, or Salary Profile (#493).      |
| [payroll-company-sheet.ts](../../../../src/lib/payroll-company-sheet.ts) / [test](../../../../src/lib/payroll-company-sheet.test.ts)                                   | Company-format 51-column read model. Slip money is the snapshot; attendance is current evidence.                                                   |
| [payroll.js](../../../../src/lib/payroll.js)                                                                                                                           | Slip figures, recorded Pay Basis/agreed amount/Payable Hours projection, February PT correction, DA lookup, and PDF filenames.                     |
| [slip-pdf.js](../../../../src/lib/slip-pdf.js)                                                                                                                         | jsPDF Payroll Slip document. It prints the shared derived figures, not a second calculation.                                                       |
| [payment-status.ts](../../../../src/lib/payment-status.ts)                                                                                                             | Shared payment badge map for the Payroll Run dashboard and My Payslips. Unknown or missing statuses read pending.                                  |

### Leads and proposals

The Lead rules are one vocabulary, one activity log, and one transaction for conversion. See [ADR-0031](../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md), [ADR-0032](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md), and [ADR-0035](../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md). ADR-0035 records agreed pricing boundaries that are not implemented; the quotation modules below describe current source.

| File                                                                                                                                                                     | Responsibility                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| [lead-stages.ts](../../../../src/lib/lead-stages.ts), [lead-activities.ts](../../../../src/lib/lead-activities.ts) / [test](../../../../src/lib/lead-activities.test.ts) | Canonical stage, activity-kind, call-outcome, and work-status lists. A note is not outreach.                 |
| [lead-stage-transitions.ts](../../../../src/lib/lead-stage-transitions.ts) / [test](../../../../src/lib/lead-stage-transitions.test.ts)                                  | Automatic stage movement only from New or Attempting Contact, and never over a human decision.               |
| [lead-lifecycle.ts](../../../../src/lib/lead-lifecycle.ts) / [test](../../../../src/lib/lead-lifecycle.test.ts)                                                          | Qualify, Nurture, Disqualify, Reopen: target stages, allowed sources, required fields, and refusal messages. |
| [lead-queues.ts](../../../../src/lib/lead-queues.ts)                                                                                                                     | Work-queue and due-date vocabulary and labels.                                                               |
| [lead-review.ts](../../../../src/lib/lead-review.ts) / [test](../../../../src/lib/lead-review.test.ts)                                                                   | Open legacy stage, owner, and canonical-Proposal review decisions. Original values stay verbatim.            |
| [lead-conversion.ts](../../../../src/lib/lead-conversion.ts) / [test](../../../../src/lib/lead-conversion.test.ts)                                                       | Conversion gate, Proposal title/priority mapping, and the follow-up work a Lead task becomes.                |
| [lead-corrections.ts](../../../../src/lib/lead-corrections.ts) / [test](../../../../src/lib/lead-corrections.test.ts)                                                    | Correction plan for an activity row: reason required, field-valid values, and no invented provenance.        |
| [lead-progress.ts](../../../../src/lib/lead-progress.ts) / [test](../../../../src/lib/lead-progress.test.ts)                                                             | Downstream Proposal and Project link states for a converted Lead, plus next-action ownership.                |
| [quotation-totals.ts](../../../../src/lib/quotation-totals.ts) / [test](../../../../src/lib/quotation-totals.test.ts)                                                    | GST-inclusive quotation totals on Decimal primitives. Missing or junk amounts are zero, never NaN.           |

### Documents, exports, and session

| File                                                                                                                        | Responsibility                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [cash-voucher-print.ts](../../../../src/lib/cash-voucher-print.ts) / [test](../../../../src/lib/cash-voucher-print.test.ts) | Standalone cash-voucher HTML. Stored total and words win; each line combines rupees and paise.                          |
| [logout.ts](../../../../src/lib/logout.ts) / [test](../../../../src/lib/logout.test.ts)                                     | Revoke the session, confirm success, then hard-replace the document with `/signin`. Concurrent calls share one request. |
| [theme.ts](../../../../src/lib/theme.ts)                                                                                    | Theme bootstrap, OS preference, explicit override storage, and the circular View Transition reveal.                     |
| [role-permissions.ts](../../../../src/lib/role-permissions.ts) / [test](../../../../src/lib/role-permissions.test.ts)       | Parses flat `resource:action` permissions and builds the grouped role editor.                                           |
| [project-tabs.js](../../../../src/lib/project-tabs.js)                                                                      | Shared project tab ids, labels, legacy aliases, and server-resolved financial-area checks.                              |

## Boundaries and decisions

- **Sanitization is one allowlist.** [ADR-0012](../../../../docs/adr/0012-rich-text-trust-boundary.md) owns the trust boundary. The browser and server engines must agree; the bypass corpus in [sanitize.test.ts](../../../../src/lib/sanitize.test.ts) is the proof.
- **Money never uses float arithmetic.** Use `src/lib/money.ts`, then format at the display sink. [CODING_STANDARDS](../../../../CODING_STANDARDS.md#formatting-and-presentation) owns the formatting rule.
- **Attendance has two punch calculations on purpose.** [ADR-0015](../../../../docs/adr/0015-two-punch-span-implementations.md) explains why the direction-gated grid and direction-agnostic Time Present stay separate. The attendance grid derives OT Amount from gate-filtered OT hours. Payroll still prices Logged Hours, not Time Present or Payable OT ([glossary](../../../../GLOSSARY.md)).
- **Logged Hours is pay evidence, not just a report input.** [ADR-0010](../../../../docs/adr/0010-hours-logged-pay-basis.md) makes it the payroll numerator. It is uncapped.
- **A Payroll Slip is a snapshot.** Readers use `slipFigures` or `normalizedSlipFigures`; they never re-price a historical slip from a current profile. [ADR-0009](../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md).
- **Salary changes are explicit operations.** `create-initial`, `correct`, `revise`, and `cancel` replace the old same-date upsert. Payroll-use evidence blocks writes. [ADR-0036](../../../../docs/adr/0036-effective-dated-salary-revisions.md).
- **Lead conversion is one server transaction.** The client helpers only decide vocabulary and refusal text. [ADR-0032](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md).
- **Client-safe means no server imports.** A module marked client-safe must not pull mysql2, Node crypto, or puppeteer into the browser bundle. `workplace.ts` in the Attendance Report follows the same rule.

## Workarounds and traps

- `R()` treats every falsy value as zero, including `false` and `''`. Pass real numeric text or a number when zero is not intended.
- `apiGet` silently omits `'all'` as well as empty values. A literal filter value of `all` needs a different transport.
- `formatDateNumeric` uses the host's `en-IN` numeric order, not an explicit `dd/mm/yyyy` format string.
- `sanitizeOptionalRichText` preserves `undefined` and `null`; a non-string is sanitized to `''`.
- `upload-validation` is a shallow prologue check. It answers "does this start like markup", not "is this a valid PDF".
- The PDF request guard allows `file:` and loopback HTTP. It applies to server-rendered PDF pages, not general browser navigation.
- The theme bootstrap is parser-blocking and tolerates blocked storage. Toggling back to the OS theme removes the stored override; rapid clicks queue one follow-up flip.
- `attendance-summary` caps an HD day at 4 credited hours, but a shorter authored span credits only that span. An unpaid HD half adds to LWP without raising payable.
- `time-present` consumes a merged punch from the following day. A day whose only punch was consumed still reports `punchCount` on its own date.
- Malformed punch timestamps sort last in their bucket and make the day uncomputable; they never throw.
- `logged-hours-source` ignores email, username, and name matches. Only the assignment's employee id or the linked account's canonical employee id establishes ownership.
- Work Period quantity is credited once, on Date Completed. A quantity outside the worked dates gets its own zero-hour row.
- `payroll-roster` deliberately ignores `has_salary_profile`. Payroll runs filter Salary Type instead, so the two rosters can differ.
- `payroll-run-roster` freezes identity and provenance only. Profile money stays mutable because slips own the month's money.
- `payroll-company-sheet` reads Designation from `position`, never a lookalike field, and marks unsupported company abbreviations unavailable instead of guessing.
- `role-permissions` hides the retired `messages` resource but keeps unknown stored resources visible for removal.
- `user-permission-editor` projects a flat grant only when an effective action changes. An unchanged nested grant must not widen flat-only access.
- `logout` treats any response without `success: true` as failure. It never navigates after a failed revocation.

## Related context

- [Domain glossary](../../../../GLOSSARY.md) owns business terms.
- [Coding standards](../../../../CODING_STANDARDS.md) owns implementation, security, data, and testing rules.
- [Documentation index](../../../../docs/README.md) lists operator guides and decision records.
- Existing tests beside each module are the current proof. This map records no test run.
