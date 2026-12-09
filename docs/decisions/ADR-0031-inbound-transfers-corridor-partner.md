# ADR-0031 — Inbound transfers through a corridor partner (diaspora plan, step 4)

Status: accepted (step 4 of the five-step diaspora plan chosen by the owner on 2026-12-08).
Date: 2026-12-08
Spec: ch. 7 (international quote), 12 ("Transfert international partenaire", "Change et
remboursement"), 13 (fees, taxes per corridor), 15 (ledger per currency), 22 (emergency stop),
27 (DEC-07, DEC-08, DEC-09, DEC-11).

## Context

A relative abroad sends money to an AP account through a licensed money-transfer operator (the
corridor partner). The partner collects from the sender in euros or dollars and does the
exchange under its own licence; Aurelius Pay receives XAF. No partner is chosen (DEC-11), so the
partner is SIMULATED. BEAC's instruction of 5 May 2026 allows remittance prefinancing only with
proof that the foreign currency was repatriated, one file per operation and a monthly report.

## Decisions

1. **Partner API** (simulated, refused in production), every request signed over its route and
   body so a signature never serves another request:
   - `POST /v1/simulated-corridor/beneficiary-checks`: can this personal AP account receive? The
     answer gives a masked name for the sender to check. Business accounts are not offered.
   - `POST /v1/simulated-corridor/inbound-quotes`: a quote for one partner transfer.
   - `POST /v1/simulated-corridor/inbound-quotes/{id}/confirm`: the partner confirms with the
     reference of its proof of repatriated currency; only then is the account credited.
2. **Two currencies, one booked.** The quote keeps the source side as the partner declares it
   (currency, amount, the partner's own fee, the rate it applied) and the received side priced by
   Aurelius Pay (amount received, our fee and taxes, the total the partner owes). The rate is the
   partner's, never ours: Aurelius Pay invents no exchange rate. Only XAF is booked: one balanced
   transaction, debit `SETTLEMENT_IN_PROGRESS:CORRIDOR:{connector}` by the total, credit the
   customer by the amount received, fee and taxes apart. No journal ever adds two currencies.
3. **Idempotency.** One transfer per partner identifier: the same identifier and body return the
   same quote, another body is `IDEMPOTENCY_CONFLICT`. A resent confirmation with the same proof is
   answered as before; with another proof it is a conflict. Concurrent confirmations credit once.
4. **Limits and stops.** The per-operation limit is checked at the quote and the daily limit at
   the confirmation under the account's lock (same placeholder values as top-ups, counted on
   inbound transfers, DEC-07). The `CORRIDOR_PARTNER` method must be open in the beneficiary's
   country and the `INBOUND_TRANSFER` circuit open, both at quote and at confirmation. A quote is
   valid 15 minutes (placeholder).
5. **Fees.** `FICTIONAL_INBOUND_TRANSFER_FEE` is 0 and its tax 10 % of 0, to be confirmed by Marc
   (DEC-08/09); the partner charges the sender its own fee, shown on the quote.
6. **BEAC file and report.** Each transfer keeps its own record (both sides, sender, purpose, proof
   reference). `GET /v1/ops/inbound-transfers/report?month=YYYY-MM` gives FINANCE, COMPLIANCE and
   AUDITOR one line per operation and totals per partner and currency pair. The sender's name is
   masked in every view (first name and initials).
7. **Customer.** `GET /v1/inbound-transfers` lists the transfers received; the screens come in
   step 5.

## Consequences

- A real partner plugs in with its own connector, credentials (secret manager) and channel
  (mutual TLS or its own signature scheme) once DEC-11 is decided; the reconciliation of what it
  owes against its payments to the bank comes with it.
- The exact content of the BEAC report (format, fields, deadline) is to be checked with the bank
  partner and compliance; the report here is the operational base.
- Refunds of an inbound transfer to the sender (ch. 12) are not built yet.
