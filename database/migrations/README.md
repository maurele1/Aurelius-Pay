# database/migrations

Numbered SQL files (`0001_name.sql`), applied in order, each in its own transaction, by
`services/api/src/database/migrate.ts` (`pnpm db:migrate`). Run them as the schema owner.

- Never edit a migration that has been applied: the runner refuses to start. Write a new one.
- Grants live in the migrations. The application role `aurelius_app` is `NOLOGIN`; each environment
  grants it to a login user whose password comes from the secret manager.

| File                                 | Content                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0001_ledger.sql`                    | Double-entry ledger, balance projection, holds, integrity triggers, grants (ADR-0001)                                                                                                                                                                                                      |
| `0002_identity_access_accounts.sql`  | Users, passkeys, sessions, PIN verifiers, backup codes, recovery, payment accounts, account numbers, lifecycle, audit (ADR-0002)                                                                                                                                                           |
| `0003_payments.sql`                  | Pricing rules (two-person, immutable), quotes, payment orders and events, single-use proofs, idempotency keys, limit counters, risk decisions, outbox (ADR-0003)                                                                                                                           |
| `0004_review_expiry_favorites.sql`   | No overlapping pricing rules (exclusion constraints), expiry of undecided reviews with release of the hold, favorites (ADR-0004)                                                                                                                                                           |
| `0005_organizations.sql`             | Organizations (SIMULATED KYB), one holder per payment account, memberships that are revoked never deleted (last owner kept), locations, tills, session audience, device links (ADR-0005)                                                                                                   |
| `0006_invoices.sql`                  | SIMULATED billers, invoices and payment requests (immutable amount, no overpayment), invoice payments with the biller's confirmation as a separate state, payment links, invoice and location targets on quotes and orders (ADR-0006)                                                      |
| `0007_refunds.sql`                   | Refund quotes and orders linked to a completed payment, back to the original payer only, capped at what was paid, two-person rule above the threshold, single-use approval proofs (ADR-0007)                                                                                               |
| `0008_agents.sql`                    | Agents (SIMULATED licence, float as an AGENT_LIABILITY account, CASH points), AGENT sessions, tills and counts, liquidity requests credited only on a verified settlement, cash deposits, versioned agent commissions (ADR-0008)                                                           |
| `0009_cash_withdrawals_disputes.sql` | Cash withdrawals reserved by the customer (PIN and passkey) and debited once after the declared delivery, single-use withdrawal codes stored as hashes, guarded state transitions, uncertain deliveries kept DISPUTED with their reservation, append-only disputes and evidence (ADR-0009) |
| `0010_payroll.sql`                   | Payroll roles, employer funding credited only on a verified settlement, payroll batches, versions (one live, frozen once approved by someone other than the preparer) and lines (each paid once per employer, period and reference), single-use payment proofs (ADR-0011)                  |

`database/seeds/placeholder_pricing.sql` holds the FICTIONAL fee and tax used in development and
tests (`pnpm db:seed`). It refuses `APP_ENV=production`.
