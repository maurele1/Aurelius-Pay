# apps/business-web

Business portal, Next.js (Phase 5, spec ch. 4, 8). A separate app with its own sessions: a
customer-app session never opens it, and its sessions never open the customer routes (ADR-0005).

Pages: sign-in with this computer's passkey, link this computer (code from the customer app),
organizations (list, open a business), one organization (status, SIMULATED verification badge,
business account and balance for owners and managers, locations and tills, team). Every view has
loading, empty, error, access-denied and offline states. Texts in French and English.

## Security

- Real WebAuthn only (`@simplewebauthn/browser`); there is no simulated authenticator here.
- First use on a computer: in the customer app, **Mon compte → Connecter le portail Business**
  shows a one-time code (5 min). The portal turns it into a token that can only register this
  computer's own passkey. The phone's passkey and PIN never come to the computer.
- Tokens stay in memory: a reload asks for the passkey again. Nothing in localStorage or cookies.
- The browser only talks to the portal's origin; `/v1/*` is proxied to the API (no CORS).
- Strict headers: CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
- The "SIMULATION" banner is shown on every page outside production.

## Run

```
pnpm db:up && pnpm db:migrate && pnpm db:seed
pnpm dev:api            # API on :3000, accepts the portal origin http://localhost:3001 by default
pnpm --filter @aurelius/business-web dev   # portal on http://localhost:3001
```

Outside development set `API_URL` (https required with `APP_ENV=production`) and, on the API,
`WEBAUTHN_BUSINESS_ORIGINS` to the portal's public origin.

## Tests

`pnpm --filter @aurelius/business-web test` (Vitest + Testing Library): sign-in, device link,
organization creation with Idempotency-Key and passkey step-up, view states, owner vs cashier
views, refresh then sign-out, FR/EN key parity, integer amount formatting.
