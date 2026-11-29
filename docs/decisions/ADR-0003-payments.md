# ADR-0003 — Quotes, pricing rules, payment authorization

- Status: accepted (Phase 3 plan approved by Marc, 2026-11-29, including the fictional placeholder
  pricing and the `PRICING_NOT_CONFIGURED` error code)
- Spec: ch. 6 (PIN), 7 (payment flow), 13 (fees and taxes), 14 (order lifecycle), 16 (risk), 18 (API)

## Decisions

1. **Server pricing from versioned rules.** `app.fee_rules` and `app.tax_rules` hold the jurisdiction,
   legal basis, collector, base, rate in basis points or fixed amount, floor/cap/threshold, rounding
   and effective dates. The API role can only read them. A rule counts only once a second person
   approved it (`prepared_by <> approved_by`, database constraint). Its computed fields never change
   (trigger); a new version replaces it, and an end date can never be set in the past, so executed
   operations keep the rule they used. No applicable fee rule, no tax rule, two overlapping rules or
   no limit → `PRICING_NOT_CONFIGURED`. A tax that legally does not apply needs an explicit 0 % rule.
2. **Fictional pricing, never in production.** `database/seeds/placeholder_pricing.sql` loads a
   fictional fee and tax (see docs/decisions/README.md), every row `placeholder = true`. The seed
   refuses `APP_ENV=production`; the pricing engine ignores placeholder rows in production, and the
   API refuses to start there while one is active. Quotes and orders carry `simulation: true`.
3. **Integer arithmetic.** `bigint` minor units, rates in basis points, one rounding mode per rule
   (`DOWN`, `UP`, `HALF_UP`). Property tests check the bounds and total = principal + fee + taxes;
   the database checks the same equality on quotes and orders.
4. **Quote hash.** SHA-256 over the canonical JSON of quote id, operation, both accounts, currency,
   principal, fee and its rule, each tax with rule id/version/amount, totals and expiry. Stored with
   the quote; recomputed at authorization. Any change means a new quote and a new authorization.
5. **Two proofs per attempt, both single use.** `POST /security/pin/verify-transaction` (PIN + order)
   checks the PIN with the Phase 2 lockout and returns a `pvt` token (SHA-256 digest stored) and a
   WebAuthn challenge = SHA-256(order id, quote hash, random nonce), restricted to the session's
   passkey. `POST /payment-orders/{id}/authorizations` first burns the proof (autocommit, so a
   failed or replayed attempt can never reuse it), then checks order, user, session, token, quote
   hash, PIN version (a PIN change invalidates old proofs) and the passkey signature. Login biometrics
   never replace the PIN: both proofs are needed for every debit.
6. **One transaction for the decision and the money.** After the proofs, one database transaction
   locks the order, re-checks expiry, quote hash, current rules, both accounts, risk and limits, then
   posts total debit, principal credit, fee revenue and each tax payable (per tax and collector) in
   one ledger transaction with reference `payment:<order id>`. Any refusal (funds, limits) rolls back
   everything; the order stays `AWAITING_AUTHORIZATION` and the payer must prove again.
7. **Order lifecycle in the database.** A trigger allows only the ch. 14 transitions, starts orders at
   `AWAITING_AUTHORIZATION` and forbids changing parties or amounts. One order per quote (unique).
   Every transition writes `payment_order_events` (append-only). Expired quotes turn their order
   `EXPIRED` when read or authorized.
8. **Risk.** A small ordered rule list (placeholders for DEC-10) returns ALLOW, STEP_UP, REVIEW or
   DENY with reasons and policy version, stored in `risk_decisions`. STEP_UP = a fresh passkey login
   (recent session), REVIEW = funds held (`ledger.create_hold`) and order `AWAITING_REVIEW` (202);
   the human review itself is Phase 8. Reasons and thresholds never reach clients.
9. **Limits without check-then-debit.** Per-account day and month counters are incremented with a
   conditional `INSERT … ON CONFLICT DO UPDATE … WHERE used + amount <= max` in the debit's
   transaction; the row lock serializes concurrent payments. Lock order: order row, account rows
   (shared), the payer's counters, then ledger balances in ascending id order — no cycle.
10. **Idempotency.** `app.idempotency_keys` binds key, user, route and a SHA-256 of the request.
    Replays return the stored status and body; a different request is `IDEMPOTENCY_CONFLICT`; a
    concurrent duplicate is `CONFLICT`. A failed call may be retried with the same key. Single
    financial effect does not depend on this table alone: order state and the unique ledger
    reference guarantee it.
11. **Outbox.** Payment events (`payment.sent`, `payment.received`, `payment.review_pending`) are
    written in the payment's transaction with identifiers only. `services/workers` delivers them with
    `FOR UPDATE SKIP LOCKED` and exponential retry through a SIMULATED connector that refuses
    production. A failed notification never changes the payment.
12. **Beneficiary lookup.** Verified given name + initial and a masked number; unknown, suspended,
    closed or other-currency accounts all answer `BENEFICIARY_UNAVAILABLE`; 30 lookups per user per
    hour. Only the payer sees an order and its receipt; the payee sees the credit on the balance.

## Consequences

- Real fees, taxes, limits and thresholds can be configured without code changes once DEC-07..10 are
  decided; the back-office screens for preparing and approving rules come with Phase 8.
- Limits are not yet per KYC level (DEC-07); review holds do not consume limits until the review
  outcome (Phase 8).
- The spec's sample authorization body (`order_id`, `quote_hash`, `challenge_id`,
  `pin_verification_token`, `device_assertion`) is followed; the challenge is issued by
  `verify-transaction` so each attempt gets fresh proofs.
