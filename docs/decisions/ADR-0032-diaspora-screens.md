# ADR-0032 — Diaspora screens and history (diaspora plan, step 5)

Status: accepted (step 5 of the five-step diaspora plan chosen by the owner on 2026-12-08).
Date: 2026-12-09
Spec: ch. 3 (history), 7 (quote, receipt), 9 ("Paiement par un tiers ou depuis la diaspora"),
12 (external connections).

## Context

Steps 1 to 4 (ADR-0028 to ADR-0031) built the money paths: top-up by mobile money and by card,
chargebacks, and inbound transfers through a corridor partner. The plan's last step gives a
customer abroad, or the relative who receives, screens in French and English.

## Decisions

1. **"Depuis l'étranger" / "From abroad"** on the home screen gathers what already exists, without
   a new money path:
   - **Send to Cameroon**: top up by card (the top-up screen opens on the card), then the ordinary
     send flow (verified name, server quote, PIN, receipt).
   - **Pay a relative's bill**: the ordinary bill flow with the bill's reference. The payer gets
     the receipt and never sees the bill's private details (ch. 9); the biller marks the bill paid.
   - **Money received from abroad**: the list of inbound transfers and, for each, the
     beneficiary's receipt with both currencies, the partner's rate (shown as declared, never used
     to compute), the amount credited, the purpose and the reference.
   - A notice says that a bank or card issuer may ask for its own check, outside Aurelius Pay
     (ch. 12).
2. **History.** The account activity gains three kinds, so every movement of the balance is
   visible: `TOPUP` (credited top-up, method and masked number), `INBOUND_TRANSFER` (sender's
   masked name, source currency, amount and partner rate) and `CARD_CHARGEBACK` (what a chargeback
   took back). Each opens its own detail screen. `GET /v1/inbound-transfers/{id}` serves the
   receipt, to its beneficiary only.

## Consequences

- Notifying the beneficiary of a bill paid by a relative needs verified contacts and rights
  (ch. 9) and comes with the notification work, not here.
- A diaspora customer with an account in another currency or country needs the multi-currency
  account of the spec (DEC-11 and the next country); nothing here assumes it.
