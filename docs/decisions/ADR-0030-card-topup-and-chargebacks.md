# ADR-0030 — Top-up by card and chargebacks (diaspora plan, step 3)

Status: accepted (step 3 of the five-step diaspora plan chosen by the owner on 2026-12-08).
Date: 2026-12-08
Spec: ch. 7 (payment flow), 12 (external connections), 13 (fees), 15 (ledger), 16 (risk),
22 (emergency stop), 27 (DEC-07, DEC-08, DEC-09, DEC-11).

## Context

Relatives abroad mostly hold Visa or Mastercard cards, often in Apple Pay or Google Pay. Step 2
(ADR-0029) added the top-up by mobile money. This step adds the card, through a card acquirer
(none chosen: DEC-11 open, connector SIMULATED). Card payments can be disputed by the cardholder
weeks later (chargeback): the acquirer then takes the money back from the platform, even if the
customer has already spent it.

## Decisions

1. **A card top-up is a wallet top-up with method `CARD`** (migration 0029): same quote, start,
   signed notice and ledger posting as ADR-0029. It has no paying number; the start returns the
   acquirer's hosted page (`hosted_page_url`), where the payer enters the card, 3-D Secure and
   Apple Pay or Google Pay. **Card data never reaches the API or the app** (the smallest card-data
   scope). Coming back to the app confirms nothing: only the acquirer's signed notice credits.
2. **Its own price and its own stop.** Fees and taxes use operation type `CARD_TOPUP`
   (`FICTIONAL_CARD_TOPUP_FEE` 0 and its 10 % tax, to be confirmed by Marc, DEC-08/09); the
   acquirer's own charge to the platform is a partner cost, outside this rule. Card top-ups stop
   with the `CARD_TOPUP` circuit, mobile money with `MOBILE_MONEY_TOPUP`. Limits are shared with
   mobile money (same daily total, ADR-0029 placeholders).
3. **Chargebacks** arrive signed (`POST /v1/simulated-funding/chargebacks`) and are all kept in
   `app.card_chargebacks` (append-only): APPLIED, UNMATCHED or MISMATCH. Only a credited card
   top-up, for its total, is charged back, and only once (unique index); a resent chargeback is
   answered as before, the same id with another body is `IDEMPOTENCY_CONFLICT`.
4. **No negative balance.** An applied chargeback is one balanced ledger transaction
   (`card-chargeback:{top-up}`): credit the acquirer's receivable by the total; debit the customer
   by what is still available of the principal, never more; debit the rest to a receivable,
   `SETTLEMENT_IN_PROGRESS:CHARGEBACK_DUE:{connector}`. The rest is not booked as a loss directly:
   losses move only by an approved two-person `ADJUSTMENT` request (ADR-0015), so finance writes it off
   through that request if it is never recovered.
5. **An account that owes part of a chargeback cannot top up by card again** (quote and start
   refuse with `ACCOUNT_RESTRICTED`, reason `CHARGEBACK_UNRECOVERED`; the database refuses it too).
   Mobile money and the rest of the account keep working.
6. **App.** "Recharger" offers the card when it is open: no number to type, the quote, then the
   secure page opens outside the app; the status screen can open it again and says when a credited
   card payment was charged back.

## Open points for Marc

- Fee of a card top-up (0 for now) and whether to pass the acquirer's charge to the customer.
- What to do with an amount owed after a chargeback: recover it from later incoming money, ask the
  customer, or write it off; and whether the account should be restricted further (risk team).
- Whether card top-ups need their own lower limits or a waiting period for new cards (risk, DEC-07).

## Consequences

- A real acquirer (for example one of those listed in the diaspora plan) plugs in behind the same
  connector interface once DEC-11 is decided; its keys go to the secret manager.
- Recovering an owed chargeback from later incoming money is a follow-up decision.
