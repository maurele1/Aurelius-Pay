# apps/operations-web

Internal operations portal, Next.js (Phase 8, spec ch. 4, 16; ADR-0013). A separate app with its
own sessions (audience OPERATIONS): only an active staff member can open one, a staff account has
no money, no organization role and no customer session, and an operations session never opens a
customer, Business or agent route.

Pages: sign-in with this computer's passkey, enrollment (one-time code → this computer's passkey),
home (my roles and the tools they open), staff (list; for access administrators: enroll, grant or
remove a role, suspend), two-person requests (approve or reject after a fresh passkey check, the
enrollment code shown once, cancel my own). Every view has loading, empty, error, access-denied
and offline states. Texts in French and English. The work queues come in the next part of Phase 8.

## Security

- Real WebAuthn only (`@simplewebauthn/browser`); the passkey must come from this portal's origin.
- Session limits (placeholders, docs/decisions): 15 minutes idle, 8 hours in all, a passkey check
  in the last 5 minutes before preparing or deciding a request.
- Two-person rule: the initiator and the person concerned never decide; the API and the database
  both refuse it. At least two active access administrators always remain.
- Tokens stay in memory: a reload asks for the passkey again. Nothing in localStorage or cookies.
- The browser only talks to the portal's origin; `/v1/*` is proxied to the API (no CORS).
- Strict headers: CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
- The "SIMULATION" banner is shown on every page outside production.

## First administrators

On a fresh, non-production database, the schema owner creates the two first access administrators
(it refuses if one already exists or when `APP_ENV=production`):

```
MIGRATION_DATABASE_URL=... pnpm --filter @aurelius/api ops:bootstrap "Admin One" "Admin Two"
```

Each gets a one-time enrollment code (24 h) to enter on `/enroll`. Every later staff member is
enrolled by one administrator and approved by another.

## Run

```
pnpm db:up && pnpm db:migrate && pnpm db:seed
pnpm dev:api            # API on :3000, accepts the portal origin http://localhost:3002 by default
pnpm --filter @aurelius/operations-web dev   # portal on http://localhost:3002
```

Outside development set `API_URL` (https required with `APP_ENV=production`) and, on the API,
`WEBAUTHN_OPERATIONS_ORIGINS` to the portal's public origin.

## Tests

`pnpm --filter @aurelius/operations-web test` (Vitest + Testing Library): sign-in, enrollment,
view states, read-only auditor, request with passkey step-up and refusal reasons, approval with the
one-time code, own request (cancel only), FR/EN key parity.
