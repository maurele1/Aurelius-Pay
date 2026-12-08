# ADR-0029 — Top-up by MTN MoMo and Orange Money (diaspora plan, step 2)

Status: accepted (step 2 of the five-step diaspora plan chosen by the owner on 2026-12-08).
Date: 2026-12-08
Spec: ch. 7 (payment flow), 12 (external connections), 13 (fees), 15 (ledger), 22 (emergency
stop), 27 (DEC-07, DEC-08, DEC-09, DEC-11).

## Context

Step 1 (ADR-0028) added funding methods per country behind connectors, all closed and SIMULATED.
This step lets a customer fund their account from a mobile-money wallet: a relative in the
diaspora can send money to a Cameroonian MoMo or Orange wallet today, and the customer moves it
into Aurelius Pay. No real operator is connected (DEC-11 open).

## Decisions

1. **Quote, then start, then notice.** `POST /v1/wallet-topups` returns a server quote (principal,
   fee, taxes, total, valid 5 min) for an open `MTN_MOMO` or `ORANGE_MONEY` method of the account's
   country. `POST /v1/wallet-topups/{id}/start` sends a collection request for the total to the
   payer's phone; the customer approves there with the operator's PIN, which never passes through
   the app. Both calls need an `Idempotency-Key`.
2. **No customer PIN.** A top-up credits the account and debits nothing on Aurelius Pay, so the
   payment PIN of ch. 6 is not asked; the operator's approval on the phone is the consent.
3. **Credit only on a signed notice.** The account is credited only when the connector's signed
   notice (`POST /v1/simulated-funding/notices`, HMAC under `SIMULATED_FUNDING_KEY`) says
   SUCCEEDED and matches the top-up exactly (connector, method, currency, total, provider
   reference). Every notice is kept in `app.funding_notices` (append-only) with its outcome:
   CREDITED, FAILED, UNMATCHED or MISMATCH. A replay with the same id and body changes nothing; the
   same id with another body is `IDEMPOTENCY_CONFLICT`. Concurrent notices credit once.
4. **Ledger.** One balanced transaction, reference `wallet-topup:{id}`: debit
   `SETTLEMENT_IN_PROGRESS` for the connector and method (the amount the operator owes us) by the
   total; credit the customer by the principal; credit `FEE_REVENUE` and `TAX_PAYABLE` by the fee
   and taxes when they are not zero. The database refuses SUCCEEDED without that exact credit.
5. **Limits under a lock.** The per-top-up and daily limits (placeholders, DEC-07) are checked when
   the request is sent, with the account row locked, so parallel starts cannot pass the daily total
   together. At most 3 top-ups wait per account; 20 quotes per customer and hour.
6. **Fees are fictional.** `FICTIONAL_TOPUP_FEE` is 0 and its tax 10 % of 0, until Marc decides
   (DEC-08, DEC-09). The operator's own charge to the payer is not modelled.
7. **Emergency stop.** Quoting and starting require the `MOBILE_MONEY_TOPUP` circuit open; a
   notice for a request already sent is still applied, so money already collected is never lost.
8. **App.** The customer app gets "Recharger": method (only open mobile-money methods), amount,
   paying number, the server quote with its SIMULATION notice, then a status screen that asks the
   server again every 5 seconds while the request waits. The phone number is shown masked.

## Consequences

- A real MTN MoMo Collections or Orange Money Web Payment connector plugs in behind the same
  interface once DEC-11 picks the providers; its own credentials go to the secret manager.
- Settlement with the operator (moving `SETTLEMENT_IN_PROGRESS` to the bank account) comes with the
  real connector and the reconciliation of ch. 15.
- Step 3 (card top-up) reuses the quote, notice and ledger pattern with the hosted card page.
