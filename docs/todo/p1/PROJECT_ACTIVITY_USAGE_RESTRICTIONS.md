# Remove Project Activity usage restrictions

**Status:** Proposed. Not implemented. **Priority:** P1.

**Target:** [ProjectActivityAssignments.jsx](../../../src/components/ProjectActivityAssignments.jsx), shown as **My Project Activities**.

## Why P1

Usage restrictions can block work logging and corrections. This takes priority over account-switching convenience.

## Requested end state

- Remove product usage restrictions from My Project Activities, including the current today-only rule for logging and changes.
- Let people select the work date instead of always using today's date in Indian Standard Time (IST).
- Inventory the current add, edit, delete, and account-availability restrictions. Remove obsolete product limits across the UI and backing APIs.
- Keep authentication, account ownership, and project permissions. Removing usage limits must not grant access to another person's records.
- Keep data-integrity checks, required descriptions, and protection against stale edits or deletes.
- Update disabled controls, explanations, and error messages to match the revised rules.

## Acceptance checks

- Add and edit a past-dated Work Period through the UI and API. Confirm the saved date and hours match.
- Confirm date boundaries use IST and that invalid time ranges remain rejected.
- Confirm authorized add, edit, and delete actions no longer fail because of removed product limits.
- Confirm unauthorized requests still fail without changing stored data.
- Confirm Logged Hours and affected reports reflect the saved changes without double-counting.
