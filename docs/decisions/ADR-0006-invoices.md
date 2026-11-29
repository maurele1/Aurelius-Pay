# ADR-0006 — Invoices, SIMULATED billers, payment requests, links and QR

- Status: accepted (Phase 5 plan approved by Marc, 2026-11-29)
- Spec: ch. 7 (payment flow), 8 (merchant payments, tills), 9 (bills), 13 (fees), 17 (data model),
  18 (Factures routes), 25 (TC-D01, TC-D02, TC-D04)

## Decisions

1. **One invoice engine.** A bill from a biller (`kind = BILL`: electricity, water, school, health,
   rent) and a payment request made at a till (`kind = SALE`) are the same `app.invoices` row:
   issuer organization, unique reference per issuer, amount, amount paid, partial allowed or not,
   optional due date and expiry, status `OPEN → PARTIALLY_PAID → PAID` (or `CANCELLED`). The
   amount, the issuer and the reference never change after creation (trigger).
2. **The quote API does not change.** Finding a bill by reference, opening a payment link or
   scanning a location QR creates a beneficiary lookup (`source` INVOICE or MERCHANT_LOCATION),
   and the payer quotes it like a transfer. The server derives the operation type:
   `BILL_PAYMENT` for a bill, `MERCHANT_PAYMENT` for a sale or a location, `INTERNAL_TRANSFER`
   otherwise. The quote hash also binds the invoice and the location when there is one (transfer
   hashes are unchanged), so the PIN and the passkey authorize exactly that invoice.
3. **Overpayment is impossible, in two places.** At authorization the order row, then the invoice
   (`FOR UPDATE`), then the accounts and balances are locked in that order; what remains is checked
   under the lock. A refused payment moves the order to `FAILED` (`INVOICE_NOT_PAYABLE`, 409, or
   `VALIDATION_FAILED` 400 with `remaining_minor` when the amount is more than what is due), and
   nothing is debited. The database checks it again: an `app.invoice_payments` row is accepted only
   for a COMPLETED order of the same invoice and amount, while the invoice is payable and not
   expired; its trigger is the only way `paid_minor` changes, and a CHECK keeps
   `paid_minor ≤ amount_minor`. One order pays at most one invoice (UNIQUE).
4. **Money and the biller's confirmation are separate states.** The payment is final when the
   ledger posts it (order `COMPLETED`). The biller's own confirmation is `biller_status` on the
   invoice payment: `NOT_REQUIRED`, `PENDING`, then `CONFIRMED` (only that change is allowed). The
   worker asks the SIMULATED biller connector after the outbox event `invoice.payment_recorded`; a
   silent biller leaves it `PENDING` and the payment is never posted again (TC-D04).
5. **Third-party payments stay private (TC-D02).** Anyone can pay a bill by its reference, but a
   payer sees only the public view (issuer, label, amounts, status) and their own payments. The
   private details of a health or school file are shown only to the issuer's owners and managers.
   An invoice is readable by a payer only after they looked it up or paid it.
6. **Payment links.** `pl1_<22-char id>.<43-char HMAC-SHA256>` signed with `PAYMENT_LINK_KEY`
   (secret manager, at least 32 bytes, different from the PIN pepper; the API refuses to start
   without it). The token carries no amount, name or reference. Opening a link only shows what is
   due: it creates no quote, no order and never debits. A request expires after 15 minutes by
   default, 7 days at most.
7. **QR codes.** A location shows a static QR `aurelius:pay?v=1&loc=<id>`: the customer types the
   amount. A request for an exact amount shows `aurelius:pay?v=1&link=<token>`. Neither authorizes
   anything; the payer still confirms the quote with their PIN.
8. **Fees.** `MERCHANT_PAYMENT` and `BILL_PAYMENT` use FICTIONAL placeholder rules, paid by the
   payer (Marc's decision 1). The merchant receives the full principal.
9. **SIMULATED billers.** Five fictional billers (Lumière Simulée, Eau Fictive, École Exemple,
   Clinique Démo, Résidence Démo) are seeded with their own organizations and accounts; the seed
   refuses `APP_ENV=production`. Their lookup connector answers from the reference:
   `UNKNOWN…` is not found, `-A<digits>` sets the amount, `PARTIAL…`/`FULL…` set partial payment
   (school and health allow it by default), `NOCONFIRM…` never confirms. Every invoice and biller
   carries `simulation: true`, shown as "SIMULÉ" in the apps.

## Consequences

- A payment put in risk review holds the funds but does not consume the invoice. When reviews can
  be approved (Phase 8), the approval must go through the same locked check; the database trigger
  already refuses an invoice payment that no longer fits.
- Refunds (Phase 5 part 3) return the principal only and never reopen a paid invoice by
  themselves.
- The `aurelius:` URI scheme is provisional until the domain is chosen (DEC-01).
