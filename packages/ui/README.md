# @aurelius/ui

Shared code of the two mobile apps (`apps/customer-mobile`, `apps/agent-mobile`), as TypeScript
source that Metro and jest compile with each app:

- `src/components.tsx`: accessible components, with the SIMULATION banner outside production;
- `src/state.tsx`: the five screen states (loading, empty, error, access denied, offline);
- `src/pin-pad.tsx`: the PIN keypad (the PIN never enters React state, storage or logs);
- `src/money.ts`, `src/account-number.ts`: integer minor units and the account number check;
- `src/api/`: the API session (access token in memory, refresh token in the secure store), its
  refresh, the passkey login, errors and Idempotency-Keys.

Translations stay in each app (`src/i18n`); the shared components use the keys `common.*`,
`pin.*` and `errors.*`, which every app defines in French and English.
