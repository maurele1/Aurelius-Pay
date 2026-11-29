# ADR-0004 — Phase 3 review fixes and the API of the customer app

- Status: accepted (Phase 4 plan approved by Marc, 2026-11-29)
- Spec: ch. 3 (interfaces, history), 5 (limits shown), 7 (payment flow), 13 (pricing rules), 16 (risk)

## Decisions

1. **One per-payment limit, the total debit.** The quote and the authorization both compare
   principal + fee + taxes with the per-payment limit, like the day and month counters. A quote
   above the limit is refused with `LIMIT_EXCEEDED` before the PIN is asked.
2. **Reviews end with their hold.** A payment sent to review holds its total for 72 h
   (placeholder, DEC-10). `app.expire_review_orders()` ends every review whose hold deadline has
   passed: hold released (or left closed if `ledger.expire_holds` already did it), order
   `EXPIRED` with reason `REVIEW_TIMEOUT`, an order event and a `payment.review_expired`
   notification, in one transaction and under the order's row lock, so it runs once even when the
   worker (every minute) and the API (before reading or cancelling a user's orders) race. Phase 8
   must capture this hold to execute an approved review, never debit a second time.
3. **A proof is burned only by its owner.** The single-use burn also matches user and session, so
   another user's attempt cannot consume someone's proof.
4. **Lookup cap under concurrency.** Count and record run in one transaction under a per-user
   advisory lock; concurrent lookups can no longer exceed 30 per hour.
5. **Pricing rules cannot overlap.** Deferred `EXCLUDE USING gist` constraints refuse two approved
   fee rules for the same operation, country, currency, channel and placeholder flag whose amount
   bands and periods overlap, and two approved versions of one tax code over the same period.
   Drafts may overlap; approving one that would overlap is refused. A new version and the end date
   of the previous one go in one transaction.
6. **Account activity** `GET /accounts/{id}/activity`, holder only (404 otherwise): payments sent
   from authorization on (drafts never confirmed are left out) and payments received. States for
   the customer: `COMPLETED`, `PENDING` (still being checked, never shown as failed), `FAILED`,
   `CANCELLED` (including expired reviews). A received payment shows the payer's verified short name
   and masked number, never the order, its fees or taxes. Filters: direction, state, period; cursor
   pagination on (time, order id).
7. **Limits** `GET /accounts/{id}/limits`: per-payment, day and month limits with what was used,
   `placeholder: true` until DEC-07.
8. **Favorites** `GET/POST/DELETE /favorites`: created only from the caller's own beneficiary lookup
   or completed payment, never from a typed number, so they reveal nothing new. They show whether
   the account can receive now, never why not. Sending to a favorite still goes through a lookup,
   a quote and both proofs. At most 50 per customer (product choice).

## Consequences

- Activity does not yet list movements that are not payments (deposits and withdrawals arrive with
  agents in Phase 6, bills in Phase 5).
- An item that changes state (pending → completed) moves in time order; a client paging at that
  instant may see it twice or miss it until refresh.
