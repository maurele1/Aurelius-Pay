# services/workers

Outbox-driven async jobs (spec ch. 19). The API writes `app.outbox_events` in the same database
transaction as the business change; workers deliver them afterwards, so a failed notification
never undoes a payment (spec ch. 7).

- `src/outbox-worker.ts`: claims pending events with `FOR UPDATE SKIP LOCKED` (several workers
  can run), marks them delivered, or schedules a retry with exponential backoff.
- `src/notification.connector.ts`: **SIMULATION** connector. It records notifications and sends
  nothing; it refuses to start when `APP_ENV=production`. Real providers arrive with DEC-11.
- `src/biller-confirmation.ts`: on `invoice.payment_recorded`, asks the **SIMULATION** biller
  connector to confirm a bill payment (`PENDING → CONFIRMED`). A silent biller leaves it pending;
  the money is already settled and is never posted again (ADR-0006).
- `src/review-expiry.ts`: every minute, ends payment reviews whose funds hold has expired
  (`app.expire_review_orders`, ADR-0004): hold released, order `EXPIRED`.

```bash
pnpm --filter @aurelius/workers dev   # needs DATABASE_URL (defaults to the local docker compose DB)
```

Payloads carry identifiers only (order id, user id): never names, amounts, PINs or tokens.
