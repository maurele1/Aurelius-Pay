# ADR-0007 — Refunds

- Status: accepted (Phase 5 plan approved by Marc, 2026-11-29: decisions 2, 3 and 5)
- Spec: ch. 7 and 14 (orders and transitions), 8 (refunds), 13 (fees and taxes on refunds), 16
  (two-person rule), 18 (Remboursements routes), 25 (TC-B08, TC-E05)

## Decisions

1. **A refund is a new order linked to the original payment.** `app.refund_quotes` and
   `app.refund_orders` reference a COMPLETED payment order. The original payment stays COMPLETED and
   its history is never rewritten. A refund goes from the organization that was paid back to the
   account that paid, never to an account typed by anyone (spec ch. 8). The database checks the
   parties on every quote and every order.
2. **Principal only (Marc's decision 2).** The original fee and taxes stay collected. The refund
   itself is priced by explicit FICTIONAL rules at zero (`FICTIONAL_REFUND_FEE`,
   `FICTIONAL_TAX_ON_REFUND_FEE`). A missing rule is still `PRICING_NOT_CONFIGURED`, never a silent
   zero. Every quote and order shows `not_refunded` (the original fee and taxes) and
   `notice_key: refund.principal_only`, and the customer app says it next to the refund (TC-E05).
   The ledger posting has two lines: the business wallet is debited and the customer wallet
   credited. The fee and tax lines of the original payment are not touched.
3. **Never beyond what was paid (TC-B08).** At approval, the refund order, then the original
   payment (`FOR UPDATE`), then the accounts are locked in that order. The sum of COMPLETED refunds
   is checked under that lock. A refund that no longer fits becomes `FAILED`
   (`REFUND_EXCEEDS_REFUNDABLE`) with nothing debited, and the API answers `VALIDATION_FAILED` (400)
   with `refundable_minor`. The database trigger checks the same sum again, so even the schema owner
   cannot complete one refund too many. The quote step refuses an amount above what remains, but it
   does not reserve it: several refunds may wait for approval at once, and approval decides.
4. **Who does what (product placeholder).** Any role can prepare a refund; a cashier only for the
   payments of its own location. Only an OWNER or a MANAGER approves. Above 100 000 XAF (strictly,
   placeholder, Marc's decision 3), the person who prepared the refund can never approve it. A
   database CHECK enforces this, and the API checks it before asking for the PIN
   (`PERMISSION_DENIED` with `details.reason = SECOND_APPROVER_REQUIRED`). At or below the threshold,
   an owner or a manager can prepare and approve alone.
5. **The approver's own PIN and passkey (Marc's decision 5).** Approval follows the payment
   authorization of ADR-0003:
   - `POST /refund-orders/{id}/pin-verifications` checks the approver's personal PIN, which counts
     toward the same lockout. It returns a single-use token and a passkey challenge bound to the
     refund and its quote hash.
   - `POST /refund-orders/{id}/authorizations` burns both proofs first, then verifies the assertion
     against the **Business portal origins only**.
   - It then re-checks the membership in the posting transaction, so a member revoked meanwhile
     cannot approve.
   - Customer sessions cannot use any refund route.
6. **Durations (placeholders).**
   - A refund quote must become an order within 15 minutes.
   - An order waits 72 hours for its approval, then becomes EXPIRED with nothing debited.
   - The PIN proof lasts 2 minutes, as for payments.
7. **No risk scoring or customer limits on refunds yet.** A refund can only return money to the
   account that paid, up to what it paid. The business wallet cannot go negative (the ledger refuses
   with `INSUFFICIENT_FUNDS`). Business limits and risk rules for refunds wait for DEC-10 and the
   Operations portal (Phase 8).

## Consequences

- The till shows `refunded_minor` per payment received. The customer's activity lists a refund
  received as `kind: REFUND` (business name and masked number, principal only).
- A refund never reopens a paid invoice by itself, and never changes the biller's confirmation.
- Tax treatment of refunds under real rules (spec ch. 13: "un remboursement du principal
  n'implique pas automatiquement le remboursement de toutes les taxes") waits for DEC-09 and DEC-19.
  The rules are versioned, so a real rule replaces the fictional one without code changes.
