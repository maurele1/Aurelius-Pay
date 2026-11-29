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
