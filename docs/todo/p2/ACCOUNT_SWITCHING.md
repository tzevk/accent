# Account switching

**Status:** Proposed. Not implemented. **Priority:** P2.

## Why P2

Account switching improves convenience. No blocked workflow or security incident was reported.

## Requested end state

- Let a person switch between their authenticated User Accounts without manually signing out and back in.
- Show the active account clearly before and after switching.
- Require authentication before adding another account. Do not treat switching as administrator impersonation.
- Replace the previous account's client state when switching. Never show its cached data under the new account.
- Keep each account's permissions separate. Handle expired sessions and removed or disabled accounts explicitly.

## Acceptance checks

- Switch between two accounts with different permissions. Confirm the active identity, visible data, and allowed actions change together.
- Confirm pending requests from the previous account cannot populate the new account's screen.
- Confirm an expired or disabled account cannot become active.
- Confirm sign-out removes the selected session without silently signing into another account.
- Check keyboard access and clear account labels in the switcher.
