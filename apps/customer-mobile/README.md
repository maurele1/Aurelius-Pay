# apps/customer-mobile

Customer app, React Native + Expo (Phase 4, spec ch. 3, 5, 6, 7).

Screens: language (FR/EN), signup (identity, PIN, backup codes), passkey login, recovery, home
(balance, holds, hide balance), receive (account number + QR), send (favorite / account number / QR
scan → quote → review → PIN → status → receipt), history with filters, receipt, account (limits,
devices, PIN change). Each screen has loading, empty, error, access-denied and offline states.

## Money and security in the app

- Amounts are integer strings in minor units; the app never computes a fee, tax or total. The review
  screen shows the server's quote, and a changed quote means a new quote and a new authorization.
- The PIN is entered on a dedicated pad, held only until it is sent, never logged or stored. PIN,
  backup-code and receipt screens block screenshots.
- The refresh token lives in the device's secure storage (`expo-secure-store`); the access token only
  in memory.
- Every financial create sends a fresh `Idempotency-Key`. If an authorization gets no answer, the app
  shows the outcome as unknown and reads the order status instead of paying again.

## SIMULATED passkey (outside production only)

Until the app has a real domain with associated-domain / asset-links files (DEC-06), development and
test builds use a SIMULATED in-app passkey (`src/auth/simulated-passkey.ts`, P-256 key in secure
storage, origin `aurelius-sim://customer-mobile`). The banner "SIMULATION" is shown on every screen.
It refuses to run when `APP_ENV=production`, and the API refuses any `aurelius-sim:` origin in
production. For local dev, add the origin to the API:

```
WEBAUTHN_ORIGINS=http://localhost:8081,aurelius-sim://customer-mobile
```

## Run

```
APP_ENV=development EXPO_PUBLIC_API_URL=http://<your-lan-ip>:3000 pnpm --filter @aurelius/customer-mobile start
```

The camera and secure storage need a dev build (`expo run:android` / `expo run:ios`) or Expo Go.
`APP_ENV=production` builds require an `https://` API URL and use the platform passkey.

## Tests

`pnpm --filter @aurelius/customer-mobile test` (jest-expo): screen states, send flow, onboarding,
account-number check digits, QR format, CBOR and the SIMULATED passkey verified by the same WebAuthn
library as the API. API types come from `@aurelius/contracts/api`, generated from the OpenAPI file.
