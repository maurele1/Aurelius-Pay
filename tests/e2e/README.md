# tests/e2e

End-to-end journeys through the real API (NestJS app + PostgreSQL), per role.

```bash
docker compose up -d --wait
pnpm test:e2e
```

`src/fake-authenticator.ts` is a test double of a phone passkey: it produces real WebAuthn
attestations and assertions (ES256), so the server's cryptographic checks run exactly as in
production. `src/contract.spec.ts` checks that `packages/contracts/openapi.yaml` lists exactly the
routes the API serves and every error code it can return.

Current journeys: individual signup to an active account, passkey login, sessions and devices,
payment PIN, recovery without SMS, cross-user permission checks, and internal payments (proofs,
idempotency, risk outcomes, beneficiary lookup, receipts, outbox delivery, simulation guards).
`src/payments-harness.ts` funds wallets as the schema owner (stand-in for cash-in, later phases).
