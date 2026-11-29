# tests/financial

Ledger invariants, concurrency and retry tests against a real PostgreSQL (spec ch. 15, 25).
They must pass before any merge.

```bash
docker compose up -d --wait
pnpm test:financial
```

The global setup creates a throwaway database on `TEST_DATABASE_URL` (default: the docker compose
database), applies all migrations, runs the tests as the `aurelius_app` role, and drops the database.
After every test, the balance projection is compared with the journal (`ledger.verify_balances()`).

`src/payments.spec.ts` runs the payment flow through the real API: concurrent debits on one balance,
racing authorizations of one order, duplicate Idempotency-Keys, concurrent limit consumption,
conservation of money (customers + fee revenue + tax payable = bank assets), and pricing-rule
configuration. Files run one after another because some tests change the shared pricing rules or
attempt TRUNCATE (see `vitest.config.ts`).
